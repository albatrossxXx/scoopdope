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

    const cyclePath = await this.detectCycle(courseId, prerequisiteId);
    if (cyclePath) {
      throw new UnprocessableEntityException(
        `Circular prerequisite detected: ${cyclePath.join(' -> ')}`,
      );
    }

    return this.prereqRepo.save(
      this.prereqRepo.create({ courseId, prerequisiteId, requiredPct }),
    );
  }

  /**
   * Detects whether adding `newPrereqId` as a prerequisite of `courseId` would
   * introduce a cycle. Returns the cycle path (starting and ending at
   * `courseId`) when a cycle would be created, or null otherwise.
   */
  async detectCycle(courseId: string, newPrereqId: string): Promise<string[] | null> {
    if (courseId === newPrereqId) return [courseId, courseId];

    const visited = new Set<string>();
    const stack: { id: string; path: string[] }[] = [
      { id: newPrereqId, path: [courseId, newPrereqId] },
    ];

    while (stack.length) {
      const { id: current, path } = stack.pop()!;
      if (visited.has(current)) continue;
      visited.add(current);

      const prereqs = await this.prereqRepo.find({ where: { courseId: current } });
      for (const p of prereqs) {
        if (p.prerequisiteId === courseId) {
          return [...path, courseId];
        }
        if (!visited.has(p.prerequisiteId)) {
          stack.push({ id: p.prerequisiteId, path: [...path, p.prerequisiteId] });
        }
      }
    }

    return null;
  }

  /**
   * Validates the entire prerequisite graph stored in the database and returns
   * every cycle found. Each cycle is a list of course IDs where the first and
   * last entries are the same course.
   */
  async validateGraph(): Promise<string[][]> {
    const all = await this.prereqRepo.find();
    const adjacency = new Map<string, string[]>();
    for (const row of all) {
      const list = adjacency.get(row.courseId) ?? [];
      list.push(row.prerequisiteId);
      adjacency.set(row.courseId, list);
    }

    const cycles: string[][] = [];
    const seenCycles = new Set<string>();
    const state = new Map<string, 'visiting' | 'done'>();

    const dfs = (node: string, path: string[]): void => {
      state.set(node, 'visiting');
      path.push(node);

      for (const next of adjacency.get(node) ?? []) {
        const nextState = state.get(next);
        if (nextState === 'visiting') {
          const startIndex = path.indexOf(next);
          const cycle = [...path.slice(startIndex), next];
          const key = cycle.join('->');
          if (!seenCycles.has(key)) {
            seenCycles.add(key);
            cycles.push(cycle);
          }
        } else if (!nextState) {
          dfs(next, path);
        }
      }

      path.pop();
      state.set(node, 'done');
    };

    for (const node of adjacency.keys()) {
      if (!state.has(node)) dfs(node, []);
    }

    return cycles;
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

import { BadRequestException, UnprocessableEntityException } from '@nestjs/common';
import { PrerequisitesService } from './prerequisites.service';

describe('PrerequisitesService cycle detection', () => {
  let edges: { courseId: string; prerequisiteId: string }[];
  let service: PrerequisitesService;

  const buildService = () => {
    const prereqRepo = {
      find: jest.fn(async ({ where }: { where?: { courseId?: string } } = {}) =>
        where?.courseId
          ? edges.filter((e) => e.courseId === where.courseId)
          : edges,
      ),
      findOne: jest.fn(async ({ where }: { where: { courseId: string; prerequisiteId: string } }) =>
        edges.find(
          (e) => e.courseId === where.courseId && e.prerequisiteId === where.prerequisiteId,
        ) ?? null,
      ),
      create: jest.fn((data) => data),
      save: jest.fn(async (data) => {
        edges.push(data);
        return data;
      }),
      remove: jest.fn(async () => undefined),
    };
    const enrollmentRepo = { find: jest.fn(async () => []) };
    const courseRepo = {
      findOne: jest.fn(async ({ where }: { where: { id: string } }) => ({ id: where.id })),
      find: jest.fn(async () => []),
    };
    return new PrerequisitesService(
      prereqRepo as any,
      enrollmentRepo as any,
      courseRepo as any,
    );
  };

  beforeEach(() => {
    edges = [];
    service = buildService();
  });

  it('allows a linear chain without cycles', async () => {
    edges = [{ courseId: 'B', prerequisiteId: 'A' }];
    expect(await service.detectCycle('C', 'B')).toBeNull();
    await expect(service.addPrerequisite('C', 'B')).resolves.toBeDefined();
  });

  it('allows diamond graphs without cycles', async () => {
    // A -> B, A -> C, B -> D, C -> D (prerequisite edges)
    edges = [
      { courseId: 'B', prerequisiteId: 'A' },
      { courseId: 'C', prerequisiteId: 'A' },
      { courseId: 'D', prerequisiteId: 'B' },
      { courseId: 'D', prerequisiteId: 'C' },
    ];
    expect(await service.detectCycle('E', 'D')).toBeNull();
    expect(await service.detectCycle('A', 'D')).toBeNull();
  });

  it('detects a direct cycle', async () => {
    edges = [{ courseId: 'B', prerequisiteId: 'A' }];
    const cycle = await service.detectCycle('A', 'B');
    expect(cycle).toEqual(['A', 'B', 'A']);
  });

  it('detects an indirect cycle and reports the path', async () => {
    edges = [
      { courseId: 'B', prerequisiteId: 'A' },
      { courseId: 'C', prerequisiteId: 'B' },
    ];
    const cycle = await service.detectCycle('A', 'C');
    expect(cycle).toEqual(['A', 'C', 'B', 'A']);
  });

  it('rejects adding a prerequisite that creates a cycle with 422', async () => {
    edges = [
      { courseId: 'B', prerequisiteId: 'A' },
      { courseId: 'C', prerequisiteId: 'B' },
    ];
    await expect(service.addPrerequisite('A', 'C')).rejects.toBeInstanceOf(
      UnprocessableEntityException,
    );
    await expect(service.addPrerequisite('A', 'C')).rejects.toThrow(/Circular prerequisite detected/);
    expect(edges).toHaveLength(2);
  });

  it('rejects self-prerequisites with 400', async () => {
    await expect(service.addPrerequisite('A', 'A')).rejects.toBeInstanceOf(BadRequestException);
  });

  it('validateGraph returns no cycles for a valid graph', async () => {
    edges = [
      { courseId: 'B', prerequisiteId: 'A' },
      { courseId: 'C', prerequisiteId: 'B' },
      { courseId: 'D', prerequisiteId: 'A' },
      { courseId: 'D', prerequisiteId: 'C' },
    ];
    expect(await service.validateGraph()).toEqual([]);
  });

  it('validateGraph identifies all existing cycles', async () => {
    edges = [
      { courseId: 'B', prerequisiteId: 'A' },
      { courseId: 'A', prerequisiteId: 'B' },
      { courseId: 'D', prerequisiteId: 'C' },
      { courseId: 'C', prerequisiteId: 'D' },
    ];
    const cycles = await service.validateGraph();
    expect(cycles).toHaveLength(2);
    for (const cycle of cycles) {
      expect(cycle[0]).toBe(cycle[cycle.length - 1]);
    }
  });
});
