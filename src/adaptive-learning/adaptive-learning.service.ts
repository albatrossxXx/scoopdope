import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { LearnerProfile, PreferredDifficulty } from './entities/learner-profile.entity';
import { Course } from '../courses/entities/course.entity';
import { QuizAttempt } from '../quizzes/entities/quiz-attempt.entity';
import { RedisService } from '../redis/redis.service';

const RECOMMENDATION_CACHE_TTL_SECONDS = 3600;
const RECOMMENDATION_CACHE_SIZE = 10;

@Injectable()
export class AdaptiveLearningService {
  private readonly logger = new Logger(AdaptiveLearningService.name);

  constructor(
    @InjectRepository(LearnerProfile)
    private readonly learnerProfileRepository: Repository<LearnerProfile>,
    @InjectRepository(Course)
    private readonly courseRepository: Repository<Course>,
    private readonly redisService: RedisService,
  ) {}

  /**
   * Update the learner profile after a course completion.
   */
  async recordCourseCompletion(
    userId: string,
    course: Course,
    timeSpentSeconds: number,
  ): Promise<LearnerProfile> {
    const profile = await this.getOrCreateProfile(userId);

    const previousCount = profile.completedCoursesCount ?? 0;
    const newCount = previousCount + 1;
    profile.avg_lesson_time_seconds =
      (profile.avg_lesson_time_seconds * previousCount + timeSpentSeconds) / newCount;
    profile.completedCoursesCount = newCount;

    profile.topic_affinity_scores = this.bumpAffinity(
      profile.topic_affinity_scores,
      course.topic,
      1,
    );
    profile.preferred_difficulty = this.derivePreferredDifficulty(
      profile,
      course.difficulty,
    );

    const saved = await this.learnerProfileRepository.save(profile);
    await this.invalidateRecommendationCache(userId);
    return saved;
  }

  /**
   * Update the learner profile after a quiz attempt.
   */
  async recordQuizAttempt(
    userId: string,
    attempt: QuizAttempt,
    course: Course,
  ): Promise<LearnerProfile> {
    const profile = await this.getOrCreateProfile(userId);

    const previousCount = profile.quizAttemptsCount ?? 0;
    const newCount = previousCount + 1;
    profile.avg_quiz_score =
      (profile.avg_quiz_score * previousCount + attempt.score) / newCount;
    profile.quizAttemptsCount = newCount;

    profile.topic_affinity_scores = this.bumpAffinity(
      profile.topic_affinity_scores,
      course.topic,
      attempt.score / 100,
    );
    profile.preferred_difficulty = this.derivePreferredDifficulty(
      profile,
      course.difficulty,
    );

    const saved = await this.learnerProfileRepository.save(profile);
    await this.invalidateRecommendationCache(userId);
    return saved;
  }

  /**
   * Return the top recommendations for a user, weighted by their
   * preferred difficulty and topic affinity scores. Results are cached
   * in Redis for one hour.
   */
  async getRecommendations(userId: string): Promise<Course[]> {
    const cacheKey = this.recommendationCacheKey(userId);
    const cached = await this.redisService.get(cacheKey);
    if (cached) {
      return JSON.parse(cached) as Course[];
    }

    const profile = await this.getOrCreateProfile(userId);
    const courses = await this.courseRepository.find();

    const ranked = courses
      .map((course) => ({
        course,
        score: this.scoreCourse(profile, course),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, RECOMMENDATION_CACHE_SIZE)
      .map((entry) => entry.course);

    await this.redisService.set(
      cacheKey,
      JSON.stringify(ranked),
      RECOMMENDATION_CACHE_TTL_SECONDS,
    );

    return ranked;
  }

  /**
   * Compute an affinity score for a course given a learner profile.
   * Exposed for unit testing.
   */
  scoreCourse(profile: LearnerProfile, course: Course): number {
    const affinity = profile.topic_affinity_scores?.[course.topic] ?? 0;
    const difficultyBonus =
      profile.preferred_difficulty === course.difficulty ? 1 : 0;
    return affinity * 2 + difficultyBonus;
  }

  private async getOrCreateProfile(userId: string): Promise<LearnerProfile> {
    let profile = await this.learnerProfileRepository.findOne({
      where: { userId },
    });
    if (!profile) {
      profile = this.learnerProfileRepository.create({
        userId,
        avg_lesson_time_seconds: 0,
        avg_quiz_score: 0,
        preferred_difficulty: PreferredDifficulty.BEGINNER,
        topic_affinity_scores: {},
        completedCoursesCount: 0,
        quizAttemptsCount: 0,
      });
      profile = await this.learnerProfileRepository.save(profile);
    }
    return profile;
  }

  private bumpAffinity(
    scores: Record<string, number> | undefined,
    topic: string,
    delta: number,
  ): Record<string, number> {
    const next = { ...(scores ?? {}) };
    next[topic] = (next[topic] ?? 0) + delta;
    return next;
  }

  private derivePreferredDifficulty(
    profile: LearnerProfile,
    courseDifficulty: PreferredDifficulty,
  ): PreferredDifficulty {
    const scores = profile.topic_affinity_scores ?? {};
    const entries = Object.entries(scores);
    if (entries.length === 0) {
      return courseDifficulty;
    }
    const [topTopic] = entries.sort((a, b) => b[1] - a[1])[0];
    if (topTopic && profile.preferred_difficulty) {
      return profile.preferred_difficulty;
    }
    return courseDifficulty;
  }

  private recommendationCacheKey(userId: string): string {
    return `adaptive-learning:recommendations:${userId}`;
  }

  private async invalidateRecommendationCache(userId: string): Promise<void> {
    try {
      await this.redisService.del(this.recommendationCacheKey(userId));
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate recommendation cache for ${userId}: ${error}`,
      );
    }
  }
}
