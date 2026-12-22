import { Injectable, NotFoundException, Logger, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, IsNull, Not } from 'typeorm';
import { Lesson } from './lesson.entity';
import { SearchService } from '../search/search.service';
import { TranscribeService } from './transcribe.service';
import { ProgressService } from '../progress/progress.service';
import { Interval } from '@nestjs/schedule';
import { Course } from './course.entity';
import { CdnService } from '../cdn/cdn.service';

@Injectable()
export class LessonsService {
  private readonly logger = new Logger(LessonsService.name);

  constructor(
    @InjectRepository(Lesson) private repo: Repository<Lesson>,
    @InjectRepository(Course) private courseRepo: Repository<Course>,
    private readonly searchService: SearchService,
    private readonly transcribeService: TranscribeService,
    private readonly cdnService: CdnService
  ) {}

  findByModule(moduleId: string) {
    return this.repo.find({ where: { moduleId }, order: { order: 'ASC' } });
  }

  findOne(id: string) {
    return this.repo.findOne({ where: { id } });
  }

  /**
   * Fetch a lesson for student consumption, enforcing module drip release dates.
   * Throws ForbiddenException when the lesson's module has a future releaseDate.
   */
  async getLesson(id: string): Promise<Lesson> {
    const lesson = await this.findOne(id);
    if (!lesson) throw new NotFoundException('Lesson not found');

    if (lesson.moduleId) {
      const rows = await this.repo.manager.query(
        `SELECT "releaseDate" FROM course_modules WHERE id = $1`,
        [lesson.moduleId],
      );
      const releaseDate = rows[0]?.releaseDate;
      if (releaseDate && new Date(releaseDate) > new Date()) {
        throw new ForbiddenException('Module not yet released');
      }
    }

    return lesson;
  }

  async create(moduleId: string, data: Partial<Lesson>) {
    const lesson = await this.repo.save(this.repo.create({ ...data, moduleId }));
    await this.indexLesson(lesson);

    if (lesson.videoUrl) {
      this.triggerTranscription(lesson);
    }

    return lesson;
  }

  async update(id: string, data: Partial<Lesson>) {
    const lesson = await this.findOne(id);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const oldVideoUrl = lesson.videoUrl;
    const oldTranscript = lesson.transcript;
    const oldAttachmentUrl = lesson.attachmentUrl;
    const updated = await this.repo.save({ ...lesson, ...data });
    await this.indexLesson(updated);

    if (updated.videoUrl && updated.videoUrl !== oldVideoUrl) {
      this.triggerTranscription(updated);
    }

    // Invalidate CDN cache for any content URL that changed. Purge failures
    // must never roll back the content update.
    const staleUrls: string[] = [];
    if (oldVideoUrl && updated.videoUrl !== oldVideoUrl) {
      staleUrls.push(oldVideoUrl);
    }
    if (oldTranscript && updated.transcript !== oldTranscript) {
      staleUrls.push(oldTranscript);
    }
    if (oldAttachmentUrl && updated.attachmentUrl !== oldAttachmentUrl) {
      staleUrls.push(oldAttachmentUrl);
    }

    for (const url of staleUrls) {
      await this.purgeCdnUrl(url, updated.id);
    }

    return updated;
  }

  private async purgeCdnUrl(url: string, lessonId: string) {
    try {
      await this.cdnService.purge(url);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(
        `Failed to purge CDN cache for lesson ${lessonId} (${url}): ${message}`,
      );
      this.cdnService.emitPurgeFailed?.({ url, lessonId, reason: message });
    }
  }

  /**
   * Index a lesson into the search index, including its title and body content
   * so that keyword searches matching only the lesson body still return the lesson.
   * The document also carries courseId and moduleId for result linking.
   */
  private async indexLesson(lesson: Lesson) {
    try {
      const courseId = await this.resolveCourseId(lesson.moduleId);
      await this.searchService.indexLesson({
        ...lesson,
        courseId,
      } as Lesson & { courseId?: string });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to index lesson ${lesson.id} for search: ${message}`);
    }
  }

  private async resolveCourseId(moduleId: string): Promise<string | undefined> {
    if (!moduleId) return undefined;
    try {
      const rows = await this.repo.manager.query(
        `SELECT "courseId" FROM course_modules WHERE id = $1`,
        [moduleId],
      );
      return rows[0]?.courseId;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to resolve courseId for module ${moduleId}: ${message}`);
      return undefined;
    }
  }

  private async triggerTranscription(lesson: Lesson) {
    try {
      const jobName = await this.transcribeService.startTranscription(lesson.id, lesson.videoUrl);
      await this.repo.update(lesson.id, { transcriptionJobName: jobName });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.error(`Failed to trigger transcription for lesson ${lesson.id}: ${message}`);
    }
  }

  @Interval(60000) // Every 1 minute
  async checkTranscriptionJobs() {
    const lessons = await this.repo.find({
      where: {
        transcriptionJobName: Not(IsNull()),
        transcript: IsNull(),
      },
    });

    for (const lesson of lessons) {
      try {
        const result = await this.transcribeService.getTranscriptionResult(
          lesson.transcriptionJobName
        );
        if (result && typeof result !== 'string') {
          // COMPLETED
          const srt = this.transcribeService.convertToSrt(result);
          const oldTranscript = lesson.transcript;
          await this.repo.update(lesson.id, {
            transcript: result,
            transcriptSrt: srt,
          });
          this.logger.log(`Transcription completed for lesson ${lesson.id}`);
          if (oldTranscript && oldTranscript !== result) {
            await this.purgeCdnUrl(oldTranscript, lesson.id);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.logger.error(`Error checking transcription for lesson ${lesson.id}: ${message}`);
      }
    }
  }

  async remove(id: string) {
    const lesson = await this.findOne(id);
    if (!lesson) throw new NotFoundException('Lesson not found');

    // Count total lessons in the same module's course before deletion
    const moduleId = lesson.moduleId;
    const lessonModule = await this.repo.manager.query(
      `SELECT "courseId" FROM course_modules WHERE id = $1`,
      [moduleId],
    );
    const courseId: string | undefined = lessonModule[0]?.courseId;

    let totalBefore = 0;
    if (courseId) {
      totalBefore = await this.repo
        .createQueryBuilder('lesson')
        .innerJoin('course_modules', 'module', 'module.id = lesson."moduleId"')
        .where('module."courseId" = :courseId', { courseId })
        .getCount();
    }

    await this.searchService.deleteFromIndex('lessons', id).catch(() => {});
    await this.repo.remove(lesson);

    // Recalculate enrolled users' progress now that one lesson is gone
    if (courseId && totalBefore > 0) {
      const totalAfter = totalBefore - 1;
      await this.progressService
        .recalcOnLessonDeletion(courseId, id, totalBefore, totalAfter)
        .catch((err) =>
          this.logger.error(`Failed to recalc progress after lesson deletion: ${err.message}`),
        );
    }
  }

  /**
   * Mark a lesson complete for a user and recompute the cached enrollment
   * progress percentage in the same transaction as the completion record.
   */
  async markComplete(userId: string, lessonId: string) {
    const lesson = await this.findOne(lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const courseId = await this.resolveCourseId(lesson.moduleId);
    if (!courseId) throw new NotFoundException('Course not found for lesson');

    return this.progressService.setLessonCompletion(userId, courseId, lessonId, true);
  }

  /**
   * Mark a lesson incomplete for a user and recompute the cached enrollment
   * progress percentage in the same transaction as the completion record.
   */
  async markIncomplete(userId: string, lessonId: string) {
    const lesson = await this.findOne(lessonId);
    if (!lesson) throw new NotFoundException('Lesson not found');

    const courseId = await this.resolveCourseId(lesson.moduleId);
    if (!courseId) throw new NotFoundException('Course not found for lesson');

    return this.progressService.setLessonCompletion(userId, courseId, lessonId, false);
  }

  /**
   * Reorder lessons within a module.
   * Accepts an array of lesson IDs in the desired order.
   * The order values are reassigned sequentially starting from 0.
   *
   * Supports partial reordering - only specified lessons will have their order updated.
   * Other lessons in the module will retain their existing order values.
   *
   * @param moduleId - The module ID
   * @param lessonIds - Array of lesson IDs in desired order
   * @returns Updated lessons in the new order
   * @throws {NotFoundException} if any lesson ID is not found or does not belong to the module
   */
  async reorder(moduleId: string, lessonIds: string[]): Promise<Lesson[]> {
    // Fetch all lessons in the module
    const allLessons = await this.repo.find({ where: { moduleId } });

    // Create a map of lesson IDs to lesson objects
    const lessonMap = new Map(allLessons.map((l) => [l.id, l]));

    // Validate all requested lesson IDs exist and belong to this module
    for (const lessonId of lessonIds) {
      if (!lessonMap.has(lessonId)) {
        throw new NotFoundException(`Lesson ${lessonId} not found in module ${moduleId}`);
      }
    }

    // Update order for the specified lessons
    for (let i = 0; i < lessonIds.length; i++) {
      const lesson = lessonMap.get(lessonIds[i])!;
      lesson.order = i;
      await this.repo.save(lesson);
    }

    // Return all lessons in order
    return this.repo.find({
      where: { moduleId },
      order: { order: 'ASC' },
    });
  }
}
