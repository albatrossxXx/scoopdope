import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Cache } from 'cache-manager';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Course, CourseStatus, DifficultyLevel } from './course.entity';
import { CourseQueryDto } from './dto/course-query.dto';
import { SearchService } from '../search/search.service';
import { MetricsService } from '../metrics/metrics.service';
import { AccessControlService } from '../access-control/access-control.service';
import { CourseVisibility } from './course.entity';

/** Event emitted when an instructor submits a course for moderation. */
export const COURSE_SUBMITTED_FOR_REVIEW = 'course.submitted_for_review';
/** Event emitted when an admin publishes a course. */
export const COURSE_PUBLISHED = 'course.published';
/** Event emitted when an admin rejects a course. */
export const COURSE_REJECTED = 'course.rejected';

/** Ordered difficulty levels from easiest to hardest. */
export const DIFFICULTY_ORDER: DifficultyLevel[] = [
  DifficultyLevel.BEGINNER,
  DifficultyLevel.INTERMEDIATE,
  DifficultyLevel.ADVANCED,
];

/** Map a difficulty level to its numeric rank (0 = beginner). */
export function difficultyRank(level: DifficultyLevel): number {
  const index = DIFFICULTY_ORDER.indexOf(level);
  return index === -1 ? 0 : index;
}

/** Return the difficulty level at the given rank, clamped to the valid range. */
export function difficultyFromRank(rank: number): DifficultyLevel {
  const clamped = Math.max(0, Math.min(DIFFICULTY_ORDER.length - 1, rank));
  return DIFFICULTY_ORDER[clamped];
}

/** Result of a single CSV row during a bulk course import. */
export interface CourseImportRowResult {
  row: number;
  title?: string;
  success: boolean;
  error?: string;
  courseId?: string;
}

/** Summary returned by {@link CoursesService.importFromCsv}. */
export interface CourseImportSummary {
  total: number;
  created: number;
  failed: number;
  results: CourseImportRowResult[];
}

@Injectable()
export class CoursesService {
  private readonly logger = new Logger(CoursesService.name);
  private readonly CACHE_KEY = 'courses:all';
  /** 5-minute TTL in milliseconds */
  private readonly CACHE_TTL = 300_000;

  constructor(
    @InjectRepository(Course) private repo: Repository<Course>,
    @Inject(CACHE_MANAGER) private cacheManager: Cache = {} as Cache,
    private readonly searchService: SearchService = {} as SearchService,
    private readonly metricsService: MetricsService = {} as MetricsService,
    private readonly eventEmitter: EventEmitter2 = {} as EventEmitter2,
    private readonly dataSource: DataSource = {} as DataSource
  ) {}

  /**
   * Resolve a course and enforce its visibility rules for the given viewer.
   *
   * This is the service-layer backstop for access control: any code path that
   * returns course content (detail, lessons, resources) must go through here so
   * that direct service calls cannot bypass the HTTP guard.
   *
   * - Missing or soft-deleted courses raise NotFoundException.
   * - Viewers who fail the visibility check raise ForbiddenException.
   */
  async findAccessibleCourse(
    id: string,
    userId?: string | null
  ): Promise<Course> {
    const course = await this.repo.findOne({ where: { id } });
    if (!course || course.isDeleted) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }

    const allowed = await this.accessControlService.canAccessCourse(course, userId ?? null);
    if (!allowed) {
      throw new ForbiddenException('You do not have access to this course');
    }

    return course;
  }

  /**
   * Get a course's detail, enforcing visibility rules for the viewer.
   */
  async findOne(id: string, userId?: string | null): Promise<Course> {
    return this.findAccessibleCourse(id, userId);
  }

  /**
   * Get a course's lessons, enforcing visibility rules for the viewer.
   */
  async findLessons(id: string, userId?: string | null): Promise<Course> {
    return this.findAccessibleCourse(id, userId);
  }

  /**
   * Get a course's resources, enforcing visibility rules for the viewer.
   */
  async findResources(id: string, userId?: string | null): Promise<Course> {
    return this.findAccessibleCourse(id, userId);
  }

  /**
   * Get the course structure (modules and their lessons), enforcing visibility
   * rules for the viewer. Modules with a future `releaseDate` are marked as
   * locked and expose their release date so clients can render a countdown
   * instead of the module content.
   */
  async getCourseStructure(id: string, userId?: string | null): Promise<any> {
    const course = await this.findAccessibleCourse(id, userId);
    const now = new Date();
    const modules = ((course as any).modules ?? []) as Array<{
      releaseDate?: Date | string | null;
      [key: string]: any;
    }>;

    const structure = modules.map((module) => {
      const releaseDate = module.releaseDate ? new Date(module.releaseDate) : null;
      const locked = !!releaseDate && releaseDate > now;
      return {
        ...module,
        locked,
        releaseDate: releaseDate ? releaseDate.toISOString() : null,
      };
    });

    return {
      ...course,
      modules: structure,
    };
  }

  /**
   * Get average rating for a course from reviews
   */
  async getAverageRating(courseId: string): Promise<number | null> {
    const course = await this.repo
      .createQueryBuilder('course')
      .leftJoinAndSelect('course.reviews', 'review')
      .where('course.id = :courseId', { courseId })
      .getOne();

    if (!course || !course.reviews || course.reviews.length === 0) {
      return null;
    }

    const sum = course.reviews.reduce((acc, review) => acc + (review.rating || 0), 0);
    return parseFloat((sum / course.reviews.length).toFixed(2));
  }

  async findAll(query: CourseQueryDto = {}) {
    const {
      search,
      level,
      category,
      language,
      price,
      difficulty,
      rating_min,
      duration_max,
      page = 1,
      limit = 20,
    } = query;

    // Cache key encodes all filter params; skip cache for search queries
    const cacheKey = !search
      ? `courses:catalog:${level ?? ''}:${category ?? ''}:${language ?? ''}:${price ?? ''}:${difficulty ?? ''}:${rating_min ?? ''}:${duration_max ?? ''}:${page}:${limit}`
      : null;

    if (cacheKey) {
      const cached = await this.cacheManager.get(cacheKey);
      if (cached) {
        this.metricsService.incrementCacheHit('courses');
        return cached;
      }
      this.metricsService.incrementCacheMiss('courses');
    }

    // Only PUBLISHED courses are visible in the public catalogue. Draft,
    // under-review, rejected, scheduled and archived courses are excluded here.
    const qb = this.repo
      .createQueryBuilder('course')
      .where('course.status = :publishedStatus', { publishedStatus: CourseStatus.PUBLISHED })
      .andWhere('course.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('(course.visibility IS NULL OR course.visibility != :privateVisibility)', {
        privateVisibility: CourseVisibility.PRIVATE,
      });

    if (search) {
      // Case-insensitive match on title/description (ILIKE handles casing).
      qb.andWhere('(course.title ILIKE :search OR course.description ILIKE :search)', {
        search: `%${search}%`,
      });
    }

    // NOTE: full-text search across courses, lessons and instructors is served
    // by SearchService (GET /v1/search). Results there are tagged with their
    // entity type ('course' | 'lesson' | 'instructor') and ranked by ts_rank.

    if (language) {
      qb.andWhere('course.language = :language', { language });
    }

    if (level) {
      qb.andWhere('course.level = :level', { level });
    }

    if (category) {
      qb.andWhere('course.category = :category', { category });
    }

    if (price === 'free') {
      qb.andWhere('course.price_usd = 0');
    } else if (price === 'paid') {
      qb.andWhere('course.price_usd > 0');
    }

    if (difficulty) {
      qb.andWhere('course.difficultyLevel = :difficulty', { difficulty });
    }

    if (rating_min !== undefined && rating_min !== null) {
      qb.andWhere('course.averageRating >= :rating', { rating: rating_min });
    }

    if (duration_max !== undefined && duration_max !== null) {
      qb.andWhere('course.durationHours <= :duration', { duration: duration_max });
    }

    qb.orderBy('course.createdAt', 'DESC')
      .skip((page - 1) * limit)
      .take(limit);

    const [items, total] = await qb.getManyAndCount();
    const result = { items, total, page, limit };

    if (cacheKey) {
      await this.cacheManager.set(cacheKey, result, this.CACHE_TTL).catch(() => {});
    }

    return result;
  }

  /**
   * Create a language variant of an existing course. The variant clones the
   * source course's metadata, is assigned the given ISO 639-1 language code,
   * shares the source's variantGroupId (so all language variants are linked),
   * and is saved as a draft awaiting translation and review.
   */
  async createVariant(courseId: string, language: string, user: { id: string }): Promise<Course> {
    const source = await this.repo.findOne({ where: { id: courseId } });
    if (!source) {
      throw new NotFoundException(`Course with id ${courseId} not found`);
    }

    if (source.instructorId && user?.id && source.instructorId !== user.id) {
      throw new ForbiddenException('You can only create variants of your own courses');
    }

    const normalizedLanguage = (language ?? '').trim().toLowerCase();
    if (!/^[a-z]{2}$/.test(normalizedLanguage)) {
      throw new BadRequestException('language must be a valid ISO 639-1 code');
    }

    if (source.language === normalizedLanguage) {
      throw new BadRequestException('Course already exists in this language');
    }

    const variantGroupId = source.variantGroupId ?? source.id;

    const existingVariant = await this.repo.findOne({
      where: { variantGroupId, language: normalizedLanguage },
    });
    if (existingVariant) {
      throw new BadRequestException('A variant for this language already exists');
    }

    const variant = this.repo.create({
      title: source.title,
      description: source.description,
      level: source.level,
      category: source.category,
      price: source.price,
      language: normalizedLanguage,
      variantGroupId,
      instructorId: source.instructorId,
      status: CourseStatus.DRAFT,
      isDeleted: false,
    });

    const saved = await this.repo.save(variant);

    // Ensure the source course is linked into the same variant group.
    if (!source.variantGroupId) {
      source.variantGroupId = variantGroupId;
      await this.repo.save(source);
    }

    await this.invalidateCache();
    return saved;
  }

  /**
   * Clone an existing course into a new draft course.
   *
   * The clone deep-copies the course structure (modules, lessons, quizzes and
   * their questions) and copies attachment/video references by reference (S3
   * objects are not duplicated). Enrollments, reviews and analytics are never
   * copied. The whole operation runs inside a single database transaction so
   * that a failure leaves no partially-cloned course behind.
   *
   * Only the owning instructor (or an admin) may clone a course.
   *
   * @returns the id of the newly created draft course.
   */
  async cloneCourse(
    courseId: string,
    user?: { id?: string; role?: string } | null
  ): Promise<{ id: string }> {
    const source = await this.repo.findOne({ where: { id: courseId } });
    if (!source || source.isDeleted) {
      throw new NotFoundException(`Course with id ${courseId} not found`);
    }

    const isAdmin = user?.role === 'admin';
    if (!isAdmin && source.instructorId && user?.id && source.instructorId !== user.id) {
      throw new ForbiddenException('You can only clone your own courses');
    }

    const clonedId = await this.dataSource.transaction(async (manager) => {
      const courseRepo = manager.getRepository(Course);

      const clone = courseRepo.create({
        title: `Copy of ${source.title}`,
        description: source.description,
        level: source.level,
        category: source.category,
        price: source.price,
        language: source.language,
        difficultyLevel: source.difficultyLevel,
        visibility: source.visibility,
        instructorId: source.instructorId,
        status: CourseStatus.DRAFT,
        isDeleted: false,
      });

      const savedClone = await courseRepo.save(clone);

      // Deep-copy modules, lessons, quizzes and attachment/video references.
      // These are loaded through the transaction manager so the copy sees a
      // consistent snapshot of the source structure.
      await this.cloneCourseStructure(manager, source.id, savedClone.id);

      return savedClone.id;
    });

    await this.invalidateCache();
    return { id: clonedId };
  }

  /**
   * Copy the structural children of a course (modules -> lessons, quizzes ->
   * questions, attachments) into a new course. Video URLs and attachment S3
   * paths are copied by reference only; no S3 objects are duplicated.
   */
  private async cloneCourseStructure(
    manager: { query: (sql: string, params?: any[]) => Promise<any> },
    sourceCourseId: string,
    targetCourseId: string
  ): Promise<void> {
    // Modules
    const modules: any[] = await manager.query(
      'SELECT * FROM modules WHERE course_id = $1 ORDER BY position ASC, created_at ASC',
      [sourceCourseId]
    );

    for (const mod of modules) {
      const insertedModule: any[] = await manager.query(
        `INSERT INTO modules (course_id, title, description, position, is_published, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW()) RETURNING id`,
        [targetCourseId, mod.title, mod.description ?? null, mod.position ?? 0, mod.is_published ?? false]
      );
      const newModuleId = insertedModule[0]?.id ?? insertedModule[0]?.ID;
      if (!newModuleId) continue;

      // Lessons (video URLs copied by reference)
      const lessons: any[] = await manager.query(
        'SELECT * FROM lessons WHERE module_id = $1 ORDER BY position ASC, created_at ASC',
        [mod.id]
      );
      for (const lesson of lessons) {
        await manager.query(
          `INSERT INTO lessons (module_id, title, content, video_url, duration, position, is_published, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())`,
          [
            newModuleId,
            lesson.title,
            lesson.content ?? null,
            lesson.video_url ?? null,
            lesson.duration ?? null,
            lesson.position ?? 0,
            lesson.is_published ?? false,
          ]
        );
      }

      // Quizzes attached to the module
      const quizzes: any[] = await manager.query(
        'SELECT * FROM quizzes WHERE module_id = $1 ORDER BY created_at ASC',
        [mod.id]
      );
      for (const quiz of quizzes) {
        const insertedQuiz: any[] = await manager.query(
          `INSERT INTO quizzes (module_id, title, description, passing_score, time_limit, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW()) RETURNING id`,
          [
            newModuleId,
            quiz.title,
            quiz.description ?? null,
            quiz.passing_score ?? null,
            quiz.time_limit ?? null,
          ]
        );
        const newQuizId = insertedQuiz[0]?.id ?? insertedQuiz[0]?.ID;
        if (!newQuizId) continue;

        const questions: any[] = await manager.query(
          'SELECT * FROM quiz_questions WHERE quiz_id = $1 ORDER BY position ASC, created_at ASC',
          [quiz.id]
        );
        for (const question of questions) {
          await manager.query(
            `INSERT INTO quiz_questions (quiz_id, question_text, question_type, options, correct_answer, points, position, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), NOW())`,
            [
              newQuizId,
              question.question_text,
              question.question_type,
              question.options ?? null,
              question.correct_answer ?? null,
              question.points ?? 1,
              question.position ?? 0,
            ]
          );
        }
      }
    }

    // Course-level attachments: S3 paths are copied by reference only.
    const attachments: any[] = await manager.query(
      'SELECT * FROM course_attachments WHERE course_id = $1 ORDER BY created_at ASC',
      [sourceCourseId]
    );
    for (const attachment of attachments) {
      await manager.query(
        `INSERT INTO course_attachments (course_id, title, file_name, s3_key, file_size, mime_type, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), NOW())`,
        [
          targetCourseId,
          attachment.title ?? null,
          attachment.file_name ?? null,
          attachment.s3_key ?? null,
          attachment.file_size ?? null,
          attachment.mime_type ?? null,
        ]
      );
    }
  }

  private parseCsvRows(file: { buffer: Buffer }): string[][] {
    const rows = this.parseCsv(file.buffer.toString('utf-8'));
    if (rows.length === 0) {
      throw new BadRequestException('CSV file contains no data rows');
    }

    const header = rows[0].map((h) => h.trim().toLowerCase());
    const titleIndex = header.indexOf('title');
    if (titleIndex === -1) {
      throw new BadRequestException('CSV must include a "title" column');
    }

    const columnIndex = (name: string) => header.indexOf(name);
    const results: CourseImportRowResult[] = [];
    let created = 0;

    for (let i = 1; i < rows.length; i++) {
      const cells = rows[i];
      const rowNumber = i + 1;
      const title = (cells[titleIndex] ?? '').trim();

      if (!title) {
        results.push({ row: rowNumber, success: false, error: 'Missing required field: title' });
        continue;
      }

      const statusValue = this.readCell(cells, columnIndex('status'));
      if (statusValue && !Object.values(CourseStatus).includes(statusValue as CourseStatus)) {
        results.push({
          row: rowNumber,
          title,
          success: false,
          error: `Invalid status: ${statusValue}`,
        });
        continue;
      }

      const priceValue = this.readCell(cells, columnIndex('price'));
      let price: number | undefined;
      if (priceValue) {
        price = Number(priceValue);
        if (Number.isNaN(price) || price < 0) {
          results.push({
            row: rowNumber,
            title,
            success: false,
            error: `Invalid price: ${priceValue}`,
          });
          continue;
        }
      }

      try {
        const course = await this.create({
          title,
          description: this.readCell(cells, columnIndex('description')) || undefined,
          level: this.readCell(cells, columnIndex('level')) || undefined,
          category: this.readCell(cells, columnIndex('category')) || undefined,
          language: this.readCell(cells, columnIndex('language')) || undefined,
          price,
          status: (statusValue as CourseStatus) || CourseStatus.DRAFT,
        });
        created++;
        results.push({ row: rowNumber, title, success: true, courseId: course.id });
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown error';
        this.logger.warn(`CSV import failed for row ${rowNumber}: ${message}`);
        results.push({ row: rowNumber, title, success: false, error: message });
      }
    }

    return {
      total: results.length,
      created,
      failed: results.length - created,
      results,
    };
  }

  /**
   * Publish a draft course, transitioning it to the PUBLISHED state so it
   * becomes visible in the public catalogue. Idempotent for already-published
   * courses; rejects courses that are not in a publishable state.
   */
  async publish(id: string): Promise<Course> {
    const course = await this.repo.findOne({ where: { id } });
    if (!course) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }

    if (course.status === CourseStatus.PUBLISHED) {
      return course;
    }

    if (course.status !== CourseStatus.DRAFT) {
      throw new BadRequestException(
        `Only draft courses can be published (current status: ${course.status})`
      );
    }

    course.status = CourseStatus.PUBLISHED;
    const saved = await this.repo.save(course);
    await this.invalidateCache();
    await this.indexForSearch(saved);
    return saved;
  }

  /**
   * Submit a draft course for moderation. Transitions the course from DRAFT
   * to UNDER_REVIEW and notifies admins that a review is pending. Only the
   * owning instructor may submit their own course.
   */
  async submitForReview(id: string, instructorId: string): Promise<Course> {
    const course = await this.repo.findOne({ where: { id } });
    if (!course) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }

    if (course.instructorId && course.instructorId !== instructorId) {
      throw new ForbiddenException('You can only submit your own courses for review');
    }

    if (course.status === CourseStatus.UNDER_REVIEW) {
      return course;
    }

    if (course.status !== CourseStatus.DRAFT && course.status !== CourseStatus.REJECTED) {
      throw new BadRequestException(
        `Only draft or rejected courses can be submitted for review (current status: ${course.status})`
      );
    }

    course.status = CourseStatus.UNDER_REVIEW;
    const saved = await this.repo.save(course);
    await this.invalidateCache();

    this.eventEmitter.emit(COURSE_SUBMITTED_FOR_REVIEW, {
      courseId: saved.id,
      title: saved.title,
      instructorId,
    });

    return saved;
  }

  /**
   * Admin action: publish a course that is under review. Transitions the
   * course to PUBLISHED and notifies the instructor of the decision.
   */
  async adminPublish(id: string): Promise<Course> {
    const course = await this.repo.findOne({ where: { id } });
    if (!course) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }

    if (course.status === CourseStatus.PUBLISHED) {
      return course;
    }

    if (course.status !== CourseStatus.UNDER_REVIEW) {
      throw new BadRequestException(
        `Only courses under review can be published (current status: ${course.status})`
      );
    }

    course.status = CourseStatus.PUBLISHED;
    const saved = await this.repo.save(course);
    await this.invalidateCache();

    this.eventEmitter.emit(COURSE_PUBLISHED, {
      courseId: saved.id,
      title: saved.title,
      instructorId: saved.instructorId,
    });

    return saved;
  }

  /**
   * Admin action: reject a course that is under review, optionally with
   * rejection notes. Transitions the course to REJECTED and notifies the
   * instructor of the decision.
   */
  async adminReject(id: string, notes?: string): Promise<Course> {
    const course = await this.repo.findOne({ where: { id } });
    if (!course) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }

    if (course.status !== CourseStatus.UNDER_REVIEW) {
      throw new BadRequestException(
        `Only courses under review can be rejected (current status: ${course.status})`
      );
    }

    course.status = CourseStatus.REJECTED;
    const saved = await this.repo.save(course);
    await this.invalidateCache();

    this.eventEmitter.emit(COURSE_REJECTED, {
      courseId: saved.id,
      title: saved.title,
      instructorId: saved.instructorId,
      notes: notes ?? null,
    });

    return saved;
  }

  /** Read a trimmed cell value by column index, tolerating missing columns. */
  private readCell(cells: string[], index: number): string {
    if (index < 0 || index >= cells.length) return '';
    return (cells[index] ?? '').trim();
  }

  /**
   * Minimal RFC-4180-ish CSV parser supporting quoted fields, escaped quotes
   * and embedded newlines. Returns an array of rows (each an array of cells).
   */
  private parseCsv(input: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let inQuotes = false;

    for (let i = 0; i < input.length; i++) {
      const char = input[i];

      if (inQuotes) {
        if (char === '"') {
          if (input[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += char;
        }
        continue;
      }

      if (char === '"') {
        inQuotes = true;
      } else if (char === ',') {
        row.push(field);
        field = '';
      } else if (char === '\n' || char === '\r') {
        if (char === '\r' && input[i + 1] === '\n') {
          i++;
        }
        row.push(field);
        field = '';
        if (row.some((cell) => cell.length > 0)) {
          rows.push(row);
        }
        row = [];
      } else {
        field += char;
      }
    }

    if (field.length > 0 || row.length > 0) {
      row.push(field);
      if (row.some((cell) => cell.length > 0)) {
        rows.push(row);
      }
    }

    return rows;
  }

  /**
   * Assess a learner's current level from their completed course history.
   * The assessed level is the highest difficulty at which the learner has
   * completed at least one course. Learners with no completed courses are
   * assessed as beginners.
   */
  async assessLearnerLevel(userId: string): Promise<DifficultyLevel> {
    const completed = await this.repo
      .createQueryBuilder('course')
      .innerJoin('course.enrollments', 'enrollment')
      .where('enrollment.userId = :userId', { userId })
      .andWhere('enrollment.status = :status', { status: 'completed' })
      .select('course.difficultyLevel', 'difficultyLevel')
      .getRawMany<{ difficultyLevel: DifficultyLevel | null }>();

    let assessedRank = 0;
    for (const row of completed) {
      if (!row.difficultyLevel) continue;
      assessedRank = Math.max(assessedRank, difficultyRank(row.difficultyLevel));
    }
    return difficultyFromRank(assessedRank);
  }

  /**
   * Recommend courses for a learner, filtered by difficulty. Recommendations
   * include courses at the learner's assessed level and at most one level
   * above it. An explicit `difficulty` override replaces auto-detection.
   */
  async getRecommendations(
    userId: string,
    options: { difficulty?: DifficultyLevel; limit?: number } = {}
  ): Promise<Course[]> {
    const { difficulty, limit = 20 } = options;

    const learnerLevel = difficulty ?? (await this.assessLearnerLevel(userId));
    const maxRank = difficultyRank(learnerLevel) + 1;
    const allowedLevels = DIFFICULTY_ORDER.filter((lvl) => difficultyRank(lvl) <= maxRank);

    const courses = await this.repo
      .createQueryBuilder('course')
      .where('course.status = :publishedStatus', { publishedStatus: CourseStatus.PUBLISHED })
      .andWhere('course.isDeleted = :isDeleted', { isDeleted: false })
      .andWhere('(course.visibility IS NULL OR course.visibility != :privateVisibility)', {
        privateVisibility: CourseVisibility.PRIVATE,
      })
      .andWhere('course.difficultyLevel IN (:...allowedLevels)', { allowedLevels })
      .orderBy('course.difficultyLevel', 'ASC')
      .addOrderBy('course.createdAt', 'DESC')
      .take(limit)
      .getMany();

    return courses;
  }

  /**
   * Index a course in the search index so it is discoverable via
   * GET /v1/search. Course documents are tagged with the 'course' entity type.
   */
  /**
   * Create a new course. Defaults to a draft course owned by the given
   * instructor when one is supplied.
   */
  async create(
    data: Partial<Course> & { instructorId?: string }
  ): Promise<Course> {
    const course = this.repo.create({
      ...data,
      status: data.status ?? CourseStatus.DRAFT,
      isDeleted: false,
    });
    const saved = await this.repo.save(course);
    await this.invalidateCache();
    return saved;
  }

  /**
   * Bulk-import courses from a CSV file. Each row is validated and created
   * independently; failures are reported per row rather than aborting.
   */
  async importFromCsv(file: { buffer: Buffer }): Promise<CourseImportSummary> {
    return this.parseCsvRows(file);
  }

  async indexForSearch(course: Course): Promise<void> {
    try {
      await this.searchService.indexCourse(course);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(`Failed to index course ${course.id} for search: ${message}`);
    }
  }

  /** Remove a course from the search index (e.g. on delete or unpublish). */
  async removeFromSearchIndex(courseId: string): Promise<void> {
    try {
      await this.searchService.removeCourse(courseId);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unknown error';
      this.logger.warn(`Failed to remove course ${courseId} from search index: ${message}`);
    }
  }

  /**
   * Load a course together with its modules and lessons for SCORM export.
   * Throws NotFoundException when the course does not exist or is deleted.
   */
  async findCourseForScormExport(id: string): Promise<Course> {
    const course = await this.repo.findOne({
      where: { id },
      relations: ['modules', 'modules.lessons'],
    });
    if (!course || course.isDeleted) {
      throw new NotFoundException(`Course with id ${id} not found`);
    }
    return course;
  }

  /**
   * Verify that the given user owns the course. Admins are allowed to export
   * any course. Throws NotFoundException when the course is missing and
   * ForbiddenException when the user is not the owner.
   */
  async assertCourseOwnership(
    courseId: string,
    user: { id: string; role?: string } | null | undefined
  ): Promise<Course> {
    const course = await this.findCourseForScormExport(courseId);
    const isAdmin = user?.role === 'admin';
    if (!isAdmin && (!user?.id || course.instructorId !== user.id)) {
      throw new ForbiddenException('You can only export courses you own');
    }
    return course;
  }

  /**
   * Create a draft course from parsed SCORM data, preserving module and lesson
   * ordering. The course is always created with CourseStatus.DRAFT.
   */
  async createFromScorm(data: {
    title: string;
    description?: string;
    language?: string;
    instructorId?: string;
    modules: Array<{
      title: string;
      description?: string;
      order?: number;
      lessons: Array<{
        title: string;
        description?: string;
        content?: string;
        order?: number;
      }>;
    }>;
  }): Promise<Course> {
    const title = (data.title ?? '').trim();
    if (!title) {
      throw new BadRequestException('SCORM package is missing a course title');
    }

    const modules = (data.modules ?? [])
      .map((mod, modIndex) => ({
        ...mod,
        order: mod.order ?? modIndex,
        lessons: (mod.lessons ?? [])
          .map((lesson, lessonIndex) => ({
            ...lesson,
            order: lesson.order ?? lessonIndex,
          }))
          .sort((a, b) => a.order - b.order),
      }))
      .sort((a, b) => a.order - b.order);

    const course = this.repo.create({
      title,
      description: data.description,
      language: data.language,
      instructorId: data.instructorId,
      status: CourseStatus.DRAFT,
      isDeleted: false,
      modules,
    } as Partial<Course>);

    const saved = await this.repo.save(course);
    await this.invalidateCache();
    return saved;
  }

  private async invalidateCache() {
    await this.cacheManager.del(this.CACHE_KEY).catch(() => {});
  }
}
