import {
  BadRequestException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { CoursePrerequisite } from './course-prerequisite.entity';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Course } from './course.entity';

@Injectable()
export class PrerequisitesService {
  constructor(
    @InjectRepository(CoursePrerequisite)
    private prereqRepo: Repository<CoursePrerequisite>,
    @InjectRepository(Enrollment)
    private enrollmentRepo: Repository<Enrollment>,
    @InjectRepository(Course)
    private courseRepo: Repository<Course>,
  ) {}

  async addPrerequisite(
    courseId: string,
    prerequisiteId: string,
    requiredPct = 100,
  ): Promise<CoursePrerequisite> {
    if (courseId === prerequisiteId) {
      throw new BadRequestException('A course cannot be its own prerequisite');
    }
    if (
      typeof requiredPct !== 'number' ||
      !Number.isFinite(requiredPct) ||
      requiredPct < 0 ||
      requiredPct > 100
    ) {
      throw new BadRequestException('requiredPct must be between 0 and 100');
    }
    const [course, prereq] = await Promise.all([
      this.courseRepo.findOne({ where: { id: courseId, isDeleted: false } }),
      this.courseRepo.findOne({ where: { id: prerequisiteId, isDeleted: false } }),
    ]);
    if (!course) throw new NotFoundException('Course not found');
    if (!prereq) throw new NotFoundException('Prerequisite course not found');

    return this.prereqRepo.save(
      this.prereqRepo.create({ courseId, prerequisiteId, requiredPct }),
    );
  }

  async removePrerequisite(courseId: string, prerequisiteId: string): Promise<void> {
    const record = await this.prereqRepo.findOne({ where: { courseId, prerequisiteId } });
    if (!record) throw new NotFoundException('Prerequisite relationship not found');
    await this.prereqRepo.remove(record);
  }

  async getPrerequisites(courseId: string): Promise<CoursePrerequisite[]> {
    return this.prereqRepo.find({
      where: { courseId },
      relations: ['prerequisite'],
    });
  }

  /** Returns the full prerequisite chain (BFS) for visualization */
  async getPrerequisiteChain(courseId: string): Promise<Record<string, string[]>> {
    const chain: Record<string, string[]> = {};
    const queue = [courseId];
    const visited = new Set<string>();

    while (queue.length) {
      const current = queue.shift()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const prereqs = await this.prereqRepo.find({ where: { courseId: current } });
      chain[current] = prereqs.map((p) => p.prerequisiteId);
      for (const p of prereqs) {
        if (!visited.has(p.prerequisiteId)) queue.push(p.prerequisiteId);
      }
    }

    return chain;
  }

  /** Validate that a user has completed enough prerequisites for a course */
  async validatePrerequisites(
    userId: string,
    courseId: string,
    adminOverride = false,
  ): Promise<{
    satisfied: boolean;
    missing: string[];
    completedCount: number;
    totalCount: number;
    requiredPct: number;
    percentage: number;
  }> {
    if (adminOverride) {
      return {
        satisfied: true,
        missing: [],
        completedCount: 0,
        totalCount: 0,
        requiredPct: 100,
        percentage: 100,
      };
    }

    const prereqs = await this.prereqRepo.find({ where: { courseId } });
    if (!prereqs.length) {
      return {
        satisfied: true,
        missing: [],
        completedCount: 0,
        totalCount: 0,
        requiredPct: 100,
        percentage: 100,
      };
    }

    const completedEnrollments = await this.enrollmentRepo.find({
      where: { userId },
      select: ['courseId', 'completedAt'],
    });

    const completedCourseIds = new Set(
      completedEnrollments.filter((e) => e.completedAt).map((e) => e.courseId),
    );

    const totalCount = prereqs.length;
    const completedCount = prereqs.filter((p) =>
      completedCourseIds.has(p.prerequisiteId),
    ).length;
    const percentage = totalCount ? Math.floor((completedCount / totalCount) * 100) : 100;
    const requiredPct = prereqs[0]?.requiredPct ?? 100;

    const missing = prereqs
      .filter((p) => !completedCourseIds.has(p.prerequisiteId))
      .map((p) => p.prerequisiteId);

    return {
      satisfied: percentage >= requiredPct,
      missing,
      completedCount,
      totalCount,
      requiredPct,
      percentage,
    };
  }

  /** Returns the prerequisite courses the user has not completed, with titles */
  async getMissingPrerequisites(
    userId: string,
    courseId: string,
  ): Promise<{ courseId: string; title: string | null }[]> {
    const { missing } = await this.validatePrerequisites(userId, courseId);
    if (!missing.length) return [];

    const missingCourses = await this.courseRepo.find({
      where: { id: In(missing) },
      select: ['id', 'title'],
    });
    const titleMap = new Map(missingCourses.map((c) => [c.id, c.title]));

    return missing.map((id) => ({
      courseId: id,
      title: titleMap.get(id) ?? null,
    }));
  }

  /** Throws if prerequisites are not met (used by enrollment) */
  async enforcePrerequisites(userId: string, courseId: string, adminOverride = false): Promise<void> {
    const { satisfied, missing, completedCount, totalCount, requiredPct } =
      await this.validatePrerequisites(userId, courseId, adminOverride);
    if (satisfied) return;

    const missingCourses = await this.courseRepo.find({
      where: { id: In(missing) },
      select: ['id', 'title'],
    });
    const titleMap = new Map(missingCourses.map((c) => [c.id, c.title]));

    throw new UnprocessableEntityException({
      message: `Completed ${completedCount}/${totalCount} prerequisites (need ${requiredPct}%)`,
      completedCount,
      totalCount,
      requiredPct,
      missingPrerequisites: missing.map((id) => ({
        courseId: id,
        title: titleMap.get(id) ?? null,
      })),
    });
  }

  /** Returns prerequisites with per-course progress for the given user */
  async getPrerequisiteStatus(courseId: string, userId: string) {
    const prereqs = await this.prereqRepo.find({
      where: { courseId },
      relations: ['prerequisite'],
    });

    if (!prereqs.length) {
      return {
        allSatisfied: true,
        completedCount: 0,
        totalCount: 0,
        requiredPct: 100,
        prerequisites: [],
      };
    }

    const enrollments = await this.enrollmentRepo.find({
      where: { userId },
      select: ['courseId', 'completedAt'],
    });

    const enrollmentMap = new Map(enrollments.map((e) => [e.courseId, e]));

    const prerequisites = prereqs.map((p) => {
      const enrollment = enrollmentMap.get(p.prerequisiteId);
      return {
        courseId: p.prerequisiteId,
        title: p.prerequisite.title,
        completed: !!enrollment?.completedAt,
        enrolled: !!enrollment,
        requiredPct: p.requiredPct ?? 100,
      };
    });

    const totalCount = prerequisites.length;
    const completedCount = prerequisites.filter((p) => p.completed).length;
    const percentage = totalCount ? Math.floor((completedCount / totalCount) * 100) : 100;
    const requiredPct = prereqs[0]?.requiredPct ?? 100;

    return {
      allSatisfied: percentage >= requiredPct,
      completedCount,
      totalCount,
      requiredPct,
      prerequisites,
    };
  }
}
