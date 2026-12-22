import { Injectable, Logger, Inject, ForbiddenException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Progress } from '../progress/progress.entity';
import { Lesson } from '../courses/lesson.entity';
import { Course } from '../courses/course.entity';
import { StudySession } from '../study-sessions/study-session.entity';
=======

export interface DateRangeFilter {
  from?: Date;
  to?: Date;
}

export interface EnrollmentTrend {
  period: string;
  count: number;
}

export interface LessonDifficulty {
  lessonId: string;
  lessonTitle: string;
  moduleId: string;
  dropCount: number;
  avgProgressAtDrop: number;
}

export interface WeeklyEnrollmentPoint {
  /** ISO week start date (YYYY-MM-DD, Monday) */
  weekStart: string;
  count: number;
}

export interface InstructorCourseSummaryRow {
  courseId: string;
  courseTitle: string;
  enrollmentCount: number;
  /** Revenue in USD from paid enrollments */
  revenue: number;
  totalCompletions: number;
  /** Completion rate as a percentage (0-100) */
  completionRate: number;
}

export interface InstructorAnalyticsSummary {
  instructorId: string;
  totalEnrollments: number;
  totalRevenue: number;
  overallCompletionRate: number;
  courses: InstructorCourseSummaryRow[];
  /** Weekly enrollment time series for the last 12 weeks (aggregated across courses) */
  weeklyEnrollments: WeeklyEnrollmentPoint[];
}

export interface LiveEnrollmentPoint {
  /** Date key (YYYY-MM-DD) */
  date: string;
  count: number;
}

export interface LiveRevenuePoint {
  /** Date key (YYYY-MM-DD) */
  date: string;
  /** Revenue in USD for that day */
  revenue: number;
}

export interface LiveCompletionRateRow {
  courseId: string;
  courseTitle: string;
  enrollmentCount: number;
  totalCompletions: number;
  /** Completion rate as a percentage (0-100) */
  completionRate: number;
}

export interface InstructorLiveMetrics {
  instructorId: string;
  /** Enrollments per day for today (hourly buckets are not required; single day series) */
  enrollmentsToday: LiveEnrollmentPoint[];
  /** Revenue per day for the current month */
  revenueThisMonth: LiveRevenuePoint[];
  /** Completion rate per course */
  completionRates: LiveCompletionRateRow[];
  /** Number of study sessions currently active across the instructor's courses */
  activeStudySessions: number;
  /** ISO timestamp when these metrics were computed */
  generatedAt: string;
}

export interface InstructorCourseAnalytics {
  courseId: string;
=======
  /** Total number of enrollments */
  totalEnrollments: number;
  /** Number of students who completed the course */
  totalCompletions: number;
  /** Completion rate as a percentage */
  completionRate: number;
  /** Students who have updated progress in the last 30 days */
  activeStudents: number;
  /** 7-day enrollment trend */
  trend7Days: EnrollmentTrend[];
  /** 14-day enrollment trend */
  trend14Days: EnrollmentTrend[];
  /** 30-day enrollment trend */
  trend30Days: EnrollmentTrend[];
  /** The lesson where most students drop off */
  primaryDropoutLesson?: LessonDifficulty;
  /** Top 5 lessons by difficulty (dropout rate) */
  difficultLessons: LessonDifficulty[];
  /** Per-lesson video engagement heatmap */
  videoHeatmap: LessonVideoHeatmap[];
}

@Injectable()
export class InstructorAnalyticsService {
  private readonly logger = new Logger(InstructorAnalyticsService.name);
  private readonly CACHE_TTL = 300; // 5 minutes
  private readonly SUMMARY_CACHE_TTL = 60; // 60 seconds — keeps new enrollments fresh
  private readonly CACHE_PREFIX = 'instructor_analytics:';
  private readonly SUMMARY_WEEKS = 12;

  constructor(
    @InjectRepository(Enrollment)
    private enrollmentRepo: Repository<Enrollment>,
    @InjectRepository(Progress)
    private progressRepo: Repository<Progress>,
    @InjectRepository(Lesson)
    private lessonRepo: Repository<Lesson>,
    @InjectRepository(Course)
    private courseRepo: Repository<Course>,
    @InjectRepository(StudySession)
    private studySessionRepo: Repository<StudySession>,
    @Inject(CACHE_MANAGER) private cache: Cache,
=======
    private instructorAssignmentService: InstructorAssignmentService,
  ) {}

  /**
   * Get a compact analytics summary for all courses owned by the instructor.
   * Returns per-course enrollment count, revenue, completion rate, and a
   * 12-week weekly enrollment time series. Every query is scoped to the
   * instructor's own course ids, so cross-instructor access is impossible.
   */
  async getSummary(instructorId: string): Promise<InstructorAnalyticsSummary> {
    const cacheKey = `${this.CACHE_PREFIX}summary:${instructorId}`;
    const cached = await this.cache.get<InstructorAnalyticsSummary>(cacheKey);
    if (cached) return cached;

    const courseIds = await this.resolveInstructorCourseIds(instructorId);

    if (!courseIds.length) {
      const empty: InstructorAnalyticsSummary = {
        instructorId,
        totalEnrollments: 0,
        totalRevenue: 0,
        overallCompletionRate: 0,
        courses: [],
        weeklyEnrollments: this.buildEmptyWeeklySeries(),
      };
      await this.cache.set(cacheKey, empty, this.SUMMARY_CACHE_TTL);
      return empty;
    }

    const courses = await this.courseRepo.findByIds(courseIds);
    const courseMap = new Map(courses.map((c) => [c.id, c]));

    const [enrollmentRows, weeklyRows] = await Promise.all([
      this.enrollmentRepo
        .createQueryBuilder('e')
        .where('e.courseId IN (:...courseIds)', { courseIds })
        .select('e.courseId', 'courseId')
        .addSelect('COUNT(*)', 'enrollmentCount')
        .addSelect(
          'SUM(CASE WHEN e.completedAt IS NOT NULL THEN 1 ELSE 0 END)',
          'completions',
        )
        .addSelect(
          'SUM(CASE WHEN e.paidAt IS NOT NULL THEN e.amountPaidUsd ELSE 0 END)',
          'revenue',
        )
        .groupBy('e.courseId')
        .getRawMany<{
          courseId: string;
          enrollmentCount: string;
          completions: string;
          revenue: string;
        }>(),
      this.getWeeklyEnrollmentSeries(courseIds),
    ]);

    const rowsByCourse = new Map(enrollmentRows.map((r) => [r.courseId, r]));

    const courseRows: InstructorCourseSummaryRow[] = courseIds.map((courseId) => {
      const row = rowsByCourse.get(courseId);
      const enrollmentCount = Number(row?.enrollmentCount ?? 0);
      const totalCompletions = Number(row?.completions ?? 0);
      const revenue = Math.round(Number(row?.revenue ?? 0) * 100) / 100;
      const completionRate =
        enrollmentCount > 0
          ? Math.round((totalCompletions / enrollmentCount) * 10000) / 100
          : 0;
      return {
        courseId,
        courseTitle: courseMap.get(courseId)?.title ?? 'Unknown Course',
        enrollmentCount,
        revenue,
        totalCompletions,
        completionRate,
      };
    });

    const totalEnrollments = courseRows.reduce((s, c) => s + c.enrollmentCount, 0);
    const totalCompletions = courseRows.reduce((s, c) => s + c.totalCompletions, 0);
    const totalRevenue =
      Math.round(courseRows.reduce((s, c) => s + c.revenue, 0) * 100) / 100;
    const overallCompletionRate =
      totalEnrollments > 0
        ? Math.round((totalCompletions / totalEnrollments) * 10000) / 100
        : 0;

    const result: InstructorAnalyticsSummary = {
      instructorId,
      totalEnrollments,
      totalRevenue,
      overallCompletionRate,
      courses: courseRows,
      weeklyEnrollments: weeklyRows,
    };

    await this.cache.set(cacheKey, result, this.SUMMARY_CACHE_TTL);
    return result;
  }

  /**
   * Get live metrics for the instructor dashboard: enrollments today,
   * revenue per day for the current month, completion rate per course and
   * the number of currently active study sessions. All queries are scoped to
   * the instructor's own courses.
   */
  async getLiveMetrics(instructorId: string): Promise<InstructorLiveMetrics> {
    const courseIds = await this.resolveInstructorCourseIds(instructorId);
    const now = new Date();
    const generatedAt = now.toISOString();

    if (!courseIds.length) {
      return {
        instructorId,
        enrollmentsToday: this.buildEmptyDailySeries(now, 1, 'count'),
        revenueThisMonth: this.buildEmptyDailySeries(
          now,
          this.daysInMonth(now),
          'revenue',
        ),
        completionRates: [],
        activeStudySessions: 0,
        generatedAt,
      };
    }

    const courses = await this.courseRepo.findByIds(courseIds);
    const courseMap = new Map(courses.map((c) => [c.id, c]));

    const startOfToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const startOfMonth = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1),
    );

    const [todayRows, monthRevenueRows, completionRows, activeSessions] =
      await Promise.all([
        this.enrollmentRepo
          .createQueryBuilder('e')
          .where('e.courseId IN (:...courseIds)', { courseIds })
          .andWhere('e.enrolledAt >= :startOfToday', { startOfToday })
          .select("TO_CHAR(e.enrolledAt, 'YYYY-MM-DD')", 'date')
          .addSelect('COUNT(*)', 'count')
          .groupBy("TO_CHAR(e.enrolledAt, 'YYYY-MM-DD')")
          .getRawMany<{ date: string; count: string }>(),
        this.enrollmentRepo
          .createQueryBuilder('e')
          .where('e.courseId IN (:...courseIds)', { courseIds })
          .andWhere('e.paidAt IS NOT NULL')
          .andWhere('e.paidAt >= :startOfMonth', { startOfMonth })
          .select("TO_CHAR(e.paidAt, 'YYYY-MM-DD')", 'date')
          .addSelect('SUM(e.amountPaidUsd)', 'revenue')
          .groupBy("TO_CHAR(e.paidAt, 'YYYY-MM-DD')")
          .getRawMany<{ date: string; revenue: string }>(),
        this.enrollmentRepo
          .createQueryBuilder('e')
          .where('e.courseId IN (:...courseIds)', { courseIds })
          .select('e.courseId', 'courseId')
          .addSelect('COUNT(*)', 'enrollmentCount')
          .addSelect(
            'SUM(CASE WHEN e.completedAt IS NOT NULL THEN 1 ELSE 0 END)',
            'completions',
          )
          .groupBy('e.courseId')
          .getRawMany<{
            courseId: string;
            enrollmentCount: string;
            completions: string;
          }>(),
        this.countActiveStudySessions(courseIds, now),
      ]);

    const todayMap = new Map(todayRows.map((r) => [r.date, Number(r.count)]));
    const enrollmentsToday: LiveEnrollmentPoint[] = this.buildEmptyDailySeries(
      now,
      1,
      'count',
    ).map((p) => ({ date: p.date, count: todayMap.get(p.date) ?? 0 }));

    const revenueMap = new Map(
      monthRevenueRows.map((r) => [r.date, Number(r.revenue)]),
    );
    const revenueThisMonth: LiveRevenuePoint[] = this.buildEmptyDailySeries(
      now,
      this.daysInMonth(now),
      'revenue',
    ).map((p) => ({
      date: p.date,
      revenue: Math.round((revenueMap.get(p.date) ?? 0) * 100) / 100,
    }));

    const completionByCourse = new Map(
      completionRows.map((r) => [r.courseId, r]),
    );
    const completionRates: LiveCompletionRateRow[] = courseIds.map(
      (courseId) => {
        const row = completionByCourse.get(courseId);
        const enrollmentCount = Number(row?.enrollmentCount ?? 0);
        const totalCompletions = Number(row?.completions ?? 0);
        const completionRate =
          enrollmentCount > 0
            ? Math.round((totalCompletions / enrollmentCount) * 10000) / 100
            : 0;
        return {
          courseId,
          courseTitle: courseMap.get(courseId)?.title ?? 'Unknown Course',
          enrollmentCount,
          totalCompletions,
          completionRate,
        };
      },
    );

    return {
      instructorId,
      enrollmentsToday,
      revenueThisMonth,
      completionRates,
      activeStudySessions: activeSessions,
      generatedAt,
    };
  }

  /**
   * Get full analytics dashboard for a specific course, optionally filtered by date range.
=======
   * When `instructorId` is provided, verifies the course belongs to that instructor
   * (admins bypass the ownership check).
   */
  async getCourseAnalytics(
    courseId: string,
    filter: DateRangeFilter = {},
    instructorId?: string,
    isAdmin = false,
  ): Promise<InstructorCourseAnalytics> {
    if (instructorId) {
      await this.assertCourseOwnership(courseId, instructorId, isAdmin);
    }

    const cacheKey = `${this.CACHE_PREFIX}${courseId}:${filter.from?.toISOString() ?? ''}:${filter.to?.toISOString() ?? ''}`;
    const cached = await this.cache.get<InstructorCourseAnalytics>(cacheKey);
    if (cached) return cached;

    const [
      totalEnrollments,
      totalCompletions,
      activeStudents,
      trend7Days,
      trend14Days,
      trend30Days,
      difficultLessons,
      videoHeatmap,
    ] = await Promise.all([
      this.countEnrollments(courseId, filter),
      this.countCompletions(courseId, filter),
      this.countActiveStudents(courseId),
      this.getEnrollmentTrend(courseId, 7),
      this.getEnrollmentTrend(courseId, 14),
      this.getEnrollmentTrend(courseId, 30),
      this.getDifficultLessons(courseId),
      this.getVideoHeatmap(courseId),
    ]);

    const completionRate =
      totalEnrollments > 0
        ? Math.round((totalCompletions / totalEnrollments) * 10000) / 100
        : 0;

    const result: InstructorCourseAnalytics = {
      courseId,
      totalEnrollments,
      totalCompletions,
      completionRate,
      activeStudents,
      trend7Days,
      trend14Days,
      trend30Days,
      primaryDropoutLesson: difficultLessons[0],
      difficultLessons,
      videoHeatmap,
    };

    await this.cache.set(cacheKey, result, this.CACHE_TTL);
    return result;
  }

  /**
   * Get analytics for all courses taught by an instructor.
   */
  async getInstructorDashboard(
    instructorId: string,
    filter: DateRangeFilter = {},
  ): Promise<{
    totalStudents: number;
    totalEnrollments: number;
    totalCompletions: number;
    overallCompletionRate: number;
    revenueSharePercent: number;
    courses: InstructorCourseAnalytics[];
  }> {
    const cacheKey = `${this.CACHE_PREFIX}instructor:${instructorId}:${filter.from?.toISOString() ?? ''}:${filter.to?.toISOString() ?? ''}`;
    const cached = await this.cache.get<any>(cacheKey);
    if (cached) return cached;

    // Find all courses taught by this instructor
    const courseIds = await this.enrollmentRepo
      .createQueryBuilder('e')
      .innerJoin('courses', 'c', 'c.id = e.courseId')
      .where('c.instructorId = :instructorId', { instructorId })
      .select('DISTINCT e.courseId', 'courseId')
      .getRawMany<{ courseId: string }>();

    const courses = await Promise.all(
      courseIds.map(({ courseId }) =>
        this.getCourseAnalytics(courseId, filter, instructorId, false),
      ),
    );

    const totalEnrollments = courses.reduce((s, c) => s + c.totalEnrollments, 0);
    const totalCompletions = courses.reduce((s, c) => s + c.totalCompletions, 0);

    // Unique students across all courses
    const uniqueStudentsRaw = await this.enrollmentRepo
      .createQueryBuilder('e')
      .innerJoin('courses', 'c', 'c.id = e.courseId')
      .where('c.instructorId = :instructorId', { instructorId })
      .select('COUNT(DISTINCT e.userId)', 'count')
      .getRawOne<{ count: string }>();

    const totalStudents = Number(uniqueStudentsRaw?.count ?? 0);
    const overallCompletionRate =
      totalEnrollments > 0
        ? Math.round((totalCompletions / totalEnrollments) * 10000) / 100
        : 0;

    const revenueSharePercent =
      await this.instructorAssignmentService.getRevenueSharePercent(instructorId);

    const result = {
      totalStudents,
      totalEnrollments,
      totalCompletions,
      overallCompletionRate,
      revenueSharePercent,
      courses,
    };

    await this.cache.set(cacheKey, result, this.CACHE_TTL);
    return result;
  }

  /**
   * Aggregate raw video events for every lesson in a course into a per-lesson
   * heatmap: completion percentage plus the most-replayed segment.
   */
  async getVideoHeatmap(courseId: string): Promise<LessonVideoHeatmap[]> {
    const SEGMENT_SIZE = 10; // seconds per heatmap bucket

    const lessons = await this.lessonRepo.find({ where: { courseId } });
    if (!lessons.length) return [];

    const lessonIds = lessons.map((l) => l.id);
    const events = await this.videoEventRepo
      .createQueryBuilder('v')
      .where('v.lessonId IN (:...lessonIds)', { lessonIds })
      .getMany();

    if (!events.length) return [];

    const byLesson = new Map<string, VideoEvent[]>();
    for (const event of events) {
      const list = byLesson.get(event.lessonId);
      if (list) list.push(event);
      else byLesson.set(event.lessonId, [event]);
    }

    const heatmaps: LessonVideoHeatmap[] = [];

    for (const lesson of lessons) {
      const lessonEvents = byLesson.get(lesson.id);
      if (!lessonEvents?.length) continue;

      const viewers = new Set<string>();
      const completers = new Set<string>();
      const segmentCounts = new Map<number, number>();

      for (const event of lessonEvents) {
        if (event.userId) viewers.add(event.userId);

        if (event.eventType === 'ended') {
          if (event.userId) completers.add(event.userId);
          else completers.add(`anon:${event.id}`);
        }

        if (event.eventType === 'seeked') {
          const bucket =
            Math.floor(event.timestampSeconds / SEGMENT_SIZE) * SEGMENT_SIZE;
          segmentCounts.set(bucket, (segmentCounts.get(bucket) ?? 0) + 1);
        }
      }

      const segments: VideoHeatmapSegment[] = Array.from(segmentCounts.entries())
        .map(([startSeconds, replayCount]) => ({
          startSeconds,
          endSeconds: startSeconds + SEGMENT_SIZE,
          replayCount,
        }))
        .sort((a, b) => a.startSeconds - b.startSeconds);

      const mostReplayedSegment = segments.reduce<VideoHeatmapSegment | undefined>(
        (best, seg) => (!best || seg.replayCount > best.replayCount ? seg : best),
        undefined,
      );

      const uniqueViewers = viewers.size;
      const completions = completers.size;
      const completionPercentage =
        uniqueViewers > 0
          ? Math.round((completions / uniqueViewers) * 10000) / 100
          : 0;

      heatmaps.push({
        lessonId: lesson.id,
        lessonTitle: lesson.title,
        uniqueViewers,
        completions,
        completionPercentage,
        mostReplayedSegment,
        segments,
      });
    }

    return heatmaps.sort(
      (a, b) => b.completionPercentage - a.completionPercentage,
    );
  }

  // ── Private helpers ──────────────────────────────────────────────────────────

  /**
   * Resolve the ids of all courses owned by the instructor. Prefers the
   * CourseInstructor join table when present, falling back to the
   * courses.instructorId column.
   */
  private async resolveInstructorCourseIds(
    instructorId: string,
  ): Promise<string[]> {
    let ids: string[] = [];

    try {
      const rows = await this.courseRepo
        .createQueryBuilder('c')
        .innerJoin('course_instructors', 'ci', 'ci.courseId = c.id')
        .where('ci.instructorId = :instructorId', { instructorId })
        .select('DISTINCT c.id', 'id')
        .getRawMany<{ id: string }>();
      ids = rows.map((r) => r.id);
    } catch (err) {
      this.logger.debug(
        `CourseInstructor lookup unavailable, falling back to courses.instructorId: ${(err as Error).message}`,
      );
    }

    if (!ids.length) {
      const rows = await this.courseRepo
        .createQueryBuilder('c')
        .where('c.instructorId = :instructorId', { instructorId })
        .select('c.id', 'id')
        .getRawMany<{ id: string }>();
      ids = rows.map((r) => r.id);
    }

    return ids;
  }

  /**
   * Build a 12-week weekly enrollment time series aggregated across the
   * given course ids. Weeks start on Monday.
   */
  private async getWeeklyEnrollmentSeries(
    courseIds: string[],
  ): Promise<WeeklyEnrollmentPoint[]> {
    const weeks = this.SUMMARY_WEEKS;
    const since = this.startOfWeek(new Date(Date.now() - (weeks - 1) * 7 * 86_400_000));

    const rows = await this.enrollmentRepo
      .createQueryBuilder('e')
      .where('e.courseId IN (:...courseIds)', { courseIds })
      .andWhere('e.enrolledAt >= :since', { since })
      .select("TO_CHAR(DATE_TRUNC('week', e.enrolledAt), 'YYYY-MM-DD')", 'weekStart')
      .addSelect('COUNT(*)', 'count')
      .groupBy("DATE_TRUNC('week', e.enrolledAt)")
      .orderBy("DATE_TRUNC('week', e.enrolledAt)", 'ASC')
      .getRawMany<{ weekStart: string; count: string }>();

    const map = new Map(rows.map((r) => [r.weekStart, Number(r.count)]));
    const series: WeeklyEnrollmentPoint[] = [];
    for (let i = weeks - 1; i >= 0; i--) {
      const d = this.startOfWeek(new Date(Date.now() - i * 7 * 86_400_000));
      const key = d.toISOString().slice(0, 10);
      series.push({ weekStart: key, count: map.get(key) ?? 0 });
    }
    return series;
  }

  /** Number of days in the UTC month containing the given date. */
  private daysInMonth(date: Date): number {
    return new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
    ).getUTCDate();
  }

  /**
   * Build a zero-filled daily series ending on the given date (UTC), covering
   * `days` consecutive days. The `mode` selects the value field name.
   */
  private buildEmptyDailySeries(
    end: Date,
    days: number,
    mode: 'count',
  ): LiveEnrollmentPoint[];
  private buildEmptyDailySeries(
    end: Date,
    days: number,
    mode: 'revenue',
  ): LiveRevenuePoint[];
  private buildEmptyDailySeries(
    end: Date,
    days: number,
    mode: 'count' | 'revenue',
  ): Array<LiveEnrollmentPoint | LiveRevenuePoint> {
    const series: Array<LiveEnrollmentPoint | LiveRevenuePoint> = [];
    const endUtc = Date.UTC(
      end.getUTCFullYear(),
      end.getUTCMonth(),
      end.getUTCDate(),
    );
    for (let i = days - 1; i >= 0; i--) {
      const key = new Date(endUtc - i * 86_400_000).toISOString().slice(0, 10);
      series.push(mode === 'count' ? { date: key, count: 0 } : { date: key, revenue: 0 });
    }
    return series;
  }

  /**
   * Count study sessions that are currently active for the given courses.
   * A session is active when it has started, has not ended, and its last
   * heartbeat is recent (within the active window).
   */
  private async countActiveStudySessions(
    courseIds: string[],
    now: Date,
  ): Promise<number> {
    if (!courseIds.length) return 0;

    const activeWindowMs = 5 * 60 * 1000; // 5 minutes
    const since = new Date(now.getTime() - activeWindowMs);

    try {
      const result = await this.studySessionRepo
        .createQueryBuilder('s')
        .where('s.courseId IN (:...courseIds)', { courseIds })
        .andWhere('s.endedAt IS NULL')
        .andWhere('s.lastHeartbeatAt >= :since', { since })
        .select('COUNT(*)', 'count')
        .getRawOne<{ count: string }>();
      return Number(result?.count ?? 0);
    } catch (err) {
      this.logger.debug(
        `Active study session lookup failed: ${(err as Error).message}`,
      );
      return 0;
    }
  }

  private buildEmptyWeeklySeries(): WeeklyEnrollmentPoint[] {
=======
    const series: WeeklyEnrollmentPoint[] = [];
    for (let i = this.SUMMARY_WEEKS - 1; i >= 0; i--) {
      const d = this.startOfWeek(new Date(Date.now() - i * 7 * 86_400_000));
      series.push({ weekStart: d.toISOString().slice(0, 10), count: 0 });
    }
    return series;
  }

  /** Return the Monday (UTC) of the week containing the given date. */
  private startOfWeek(date: Date): Date {
    const d = new Date(
      Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()),
    );
    const day = d.getUTCDay(); // 0 = Sunday
    const diff = (day + 6) % 7; // days since Monday
    d.setUTCDate(d.getUTCDate() - diff);
    return d;
  }

  /**
   * Ensure the given course is owned by the instructor. Admins bypass the check.
   * Throws ForbiddenException when the course is not owned by the instructor.
   */
  private async assertCourseOwnership(
    courseId: string,
    instructorId: string,
    isAdmin: boolean,
  ): Promise<void> {
    if (isAdmin) return;

    const row = await this.enrollmentRepo
      .createQueryBuilder('e')
      .innerJoin('courses', 'c', 'c.id = e.courseId')
      .where('c.id = :courseId', { courseId })
      .andWhere('c.instructorId = :instructorId', { instructorId })
      .select('c.id', 'id')
      .getRawOne<{ id: string }>();

    if (!row) {
      this.logger.warn(
        `Instructor ${instructorId} attempted to access analytics for course ${courseId} without ownership`,
      );
      throw new ForbiddenException(
        'You do not have permission to access analytics for this course',
      );
    }
  }

  private async countEnrollments(
    courseId: string,
    filter: DateRangeFilter,
  ): Promise<number> {
    const qb = this.enrollmentRepo
      .createQueryBuilder('e')
      .where('e.courseId = :courseId', { courseId });

    if (filter.from) qb.andWhere('e.enrolledAt >= :from', { from: filter.from });
    if (filter.to) qb.andWhere('e.enrolledAt <= :to', { to: filter.to });

    return qb.getCount();
  }

  private async countCompletions(
    courseId: string,
    filter: DateRangeFilter,
  ): Promise<number> {
    const qb = this.enrollmentRepo
      .createQueryBuilder('e')
      .where('e.courseId = :courseId', { courseId })
      .andWhere('e.completedAt IS NOT NULL');

    if (filter.from) qb.andWhere('e.completedAt >= :from', { from: filter.from });
    if (filter.to) qb.andWhere('e.completedAt <= :to', { to: filter.to });

    return qb.getCount();
  }

  private async countActiveStudents(courseId: string): Promise<number> {
    const since = new Date(Date.now() - 30 * 86_400_000);
    const result = await this.progressRepo
      .createQueryBuilder('p')
      .where('p.courseId = :courseId', { courseId })
      .andWhere('p.updatedAt >= :since', { since })
      .select('COUNT(DISTINCT p.userId)', 'count')
      .getRawOne<{ count: string }>();
    return Number(result?.count ?? 0);
  }

  /**
   * Build a daily enrollment trend for the last N days.
   */
  private async getEnrollmentTrend(
    courseId: string,
    days: number,
  ): Promise<EnrollmentTrend[]> {
    const since = new Date(Date.now() - days * 86_400_000);
    const rows = await this.enrollmentRepo
      .createQueryBuilder('e')
      .where('e.courseId = :courseId', { courseId })
      .andWhere('e.enrolledAt >= :since', { since })
      .select("TO_CHAR(e.enrolledAt, 'YYYY-MM-DD')", 'period')
      .addSelect('COUNT(*)', 'count')
      .groupBy("TO_CHAR(e.enrolledAt, 'YYYY-MM-DD')")
      .orderBy("TO_CHAR(e.enrolledAt, 'YYYY-MM-DD')", 'ASC')
      .getRawMany<{ period: string; count: string }>();

    // Build complete date range with zeros for missing days
    const map = new Map(rows.map((r) => [r.period, Number(r.count)]));
    const trend: EnrollmentTrend[] = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86_400_000);
      const key = d.toISOString().slice(0, 10);
      trend.push({ period: key, count: map.get(key) ?? 0 });
    }
    return trend;
  }

  /**
   * Identify lessons where students stop progressing (dropout points).
   * A "dropout" is a progress record where progressPct < 100 and the lesson
   * appears as the last lesson touched. We rank by dropout count descending.
   */
  private async getDifficultLessons(
    courseId: string,
  ): Promise<LessonDifficulty[]> {
    // Find students who haven't completed the course
    const dropRows = await this.progressRepo
      .createQueryBuilder('p')
      .where('p.courseId = :courseId', { courseId })
      .andWhere('p.completedAt IS NULL')
      .andWhere('p.lessonId IS NOT NULL')
      .andWhere('p.progressPct > 0')
      .andWhere('p.progressPct < 100')
      .select('p.lessonId', 'lessonId')
      .addSelect('COUNT(*)', 'dropCount')
      .addSelect('AVG(p.progressPct)', 'avgProgressAtDrop')
      .groupBy('p.lessonId')
      .orderBy('COUNT(*)', 'DESC')
      .limit(5)
      .getRawMany<{ lessonId: string; dropCount: string; avgProgressAtDrop: string }>();

    if (!dropRows.length) return [];

    const lessonIds = dropRows.map((r) => r.lessonId);
    const lessons = await this.lessonRepo.findByIds(lessonIds);
    const lessonMap = new Map(lessons.map((l) => [l.id, l]));

    return dropRows.map((row) => {
      const lesson = lessonMap.get(row.lessonId);
      return {
        lessonId: row.lessonId,
        lessonTitle: lesson?.title ?? 'Unknown Lesson',
        moduleId: lesson?.moduleId ?? '',
        dropCount: Number(row.dropCount),
        avgProgressAtDrop: Math.round(Number(row.avgProgressAtDrop) * 100) / 100,
      };
    });
  }
}
