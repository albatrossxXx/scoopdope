import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  OneToMany,
  ManyToOne,
  JoinColumn,
  Index,
} from 'typeorm';
import { CourseModule } from './course-module.entity';
import { User } from '../users/user.entity';
import { Review } from './review.entity';
import { CoursePrerequisite } from './course-prerequisite.entity';
import { Category } from './category.entity';

export enum CourseStatus {
  DRAFT = 'draft',
  UNDER_REVIEW = 'under_review',
  PENDING_REVIEW = 'pending_review',
  SCHEDULED = 'scheduled',
  PENDING = 'pending',
  PUBLISHED = 'published',
  REJECTED = 'rejected',
  ARCHIVED = 'archived',
}

export enum CourseDifficulty {
  BEGINNER = 'beginner',
  INTERMEDIATE = 'intermediate',
  ADVANCED = 'advanced',
}

export enum CourseVisibility {
  PUBLIC = 'public',
  UNLISTED = 'unlisted',
  ENROLLED_ONLY = 'enrolled_only',
  PRIVATE = 'private',
}

@Entity('courses')
@Index('IDX_courses_search_vector', ['searchVector'], { fulltext: true })
@Index('IDX_courses_status_language', ['status', 'language'])
@Index('IDX_courses_status_difficulty', ['status', 'difficultyLevel'])
@Index('IDX_courses_status_rating', ['status', 'averageRating'])
@Index('IDX_courses_status_duration', ['status', 'durationHours'])
@Index('IDX_courses_status_price', ['status', 'priceUsd'])
export class Course {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  title: string;

  @Column('text')
  description: string;

  /** @deprecated use difficultyLevel instead */
  @Column({ default: 'beginner' })
  level: string;

  /** Difficulty level used for course discovery filters. */
  @Column({ type: 'enum', enum: CourseDifficulty, default: CourseDifficulty.BEGINNER })
  difficultyLevel: CourseDifficulty;

  /** ISO 639-1 language code of the course content: "en", "fr", "ar", "es" */
  @Column({ type: 'varchar', length: 2, default: 'en' })
  language: string;

  /**
   * Groups language variants of the same course together.
   * All variants (e.g. English and Spanish) share the same variantGroupId.
   * Null for courses that have no language variants.
   */
  @Column({ nullable: true, type: 'uuid' })
  variantGroupId: string | null;

  @Column({ default: 0 })
  durationHours: number;

  @Column({ type: 'enum', enum: CourseStatus, default: CourseStatus.DRAFT })
  status: CourseStatus;

  /**
   * Visibility level controlling who may discover and access the course.
   * - public: listed in search and accessible to everyone
   * - unlisted: accessible via direct link but hidden from search
   * - enrolled_only: accessible only to enrolled learners
   * - private: accessible only to the instructor and admins
   */
  @Column({ type: 'enum', enum: CourseVisibility, default: CourseVisibility.PUBLIC })
  visibility: CourseVisibility;

  /** @deprecated use status instead */
  @Column({ default: false })
  isPublished: boolean;

  @Column({ default: false })
  isDeleted: boolean;

  @Column({ default: false })
  requiresKyc: boolean;

  @Column({ nullable: true })
  instructorId: string;

  @Column({ nullable: true })
  thumbnailUrl: string;

  /** Base price in USD; null or 0 means free */
  @Column({ type: 'decimal', precision: 10, scale: 2, nullable: true, default: null })
  priceUsd: number | null;

  @Column({ type: 'jsonb', nullable: true })
  skills: string[];

  /** Course tags/categories for discovery and filtering (e.g. "defi", "nft", "stellar-basics") */
  @Column({ type: 'jsonb', nullable: true, default: () => "'[]'" })
  tags: string[];

  @Column({ nullable: true, type: 'timestamptz' })
  scheduledAt: Date | null;

  @Column({ nullable: true, type: 'timestamptz' })
  publishedAt: Date | null;

  /** Optional notes provided by the admin when rejecting a course. */
  @Column({ nullable: true, type: 'text' })
  rejectionNotes: string | null;

  /**
   * Current content version of the course.
   * Incremented when an instructor publishes a new version; enrollments
   * freeze the version they started on so in-progress learners are unaffected.
   */
  @Column({ type: 'int', default: 1 })
  version: number;

  /**
   * Maximum number of students that can be enrolled simultaneously.
   * Null means unlimited.
   */
  @Column({ nullable: true, type: 'int' })
  maxEnrollment: number | null;

  /** Array of learning outcomes for the course */
  @Column({ type: 'jsonb', nullable: true })
  learningOutcomes: string[];

  /**
   * Generated full-text search vector over title and description.
   * Weighted so title matches rank higher than description matches.
   * Backed by a GIN index for efficient ts_rank queries.
   */
  @Column({
    type: 'tsvector',
    nullable: true,
    select: false,
    asExpression: `setweight(to_tsvector('english', coalesce(title, '')), 'A') || setweight(to_tsvector('english', coalesce(description, '')), 'B')`,
    generatedType: 'STORED',
  })
  searchVector: string;

  // Why: SET NULL preserves course when instructor is deleted; course remains accessible but unassigned.
  @ManyToOne(() => User, { nullable: true, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'instructorId' })
  instructor: User;

  /** Optional category. SET NULL on category deletion so courses become uncategorised. */
  @Column({ nullable: true, type: 'uuid' })
  categoryId: string | null;

  @ManyToOne(() => Category, { nullable: true, eager: false, onDelete: 'SET NULL' })
  @JoinColumn({ name: 'categoryId' })
  category: Category | null;

  @OneToMany(() => CourseModule, (m) => m.course, { cascade: ['remove'] })
  modules: CourseModule[];

  @OneToMany(() => Review, (review) => review.course, { cascade: ['remove'] })
  reviews: Review[];

  /** Prerequisite courses that must be completed before enrolling in this course. */
  @OneToMany(() => CoursePrerequisite, (cp) => cp.course, { cascade: ['remove'] })
  prerequisites: CoursePrerequisite[];

  /** Inverse side: courses that list this course as a prerequisite. */
  @OneToMany(() => CoursePrerequisite, (cp) => cp.prerequisiteCourse)
  prerequisiteOf: CoursePrerequisite[];

  /** Denormalised average rating (0-5) used for rating filters and sorting. */
  @Column({ type: 'decimal', precision: 3, scale: 2, nullable: true, default: null })
  averageRating: number | null;

  @CreateDateColumn()
  createdAt: Date;

  /**
   * Whether the course is visible to students.
   * Draft courses are hidden until an instructor publishes them.
   */
  get isVisibleToStudents(): boolean {
    return this.status === CourseStatus.PUBLISHED;
  }

  /**
   * Transition the course from draft to published.
   * Sets the publish timestamp and keeps the deprecated isPublished flag in sync.
   */
  publish(): void {
    this.status = CourseStatus.PUBLISHED;
    this.isPublished = true;
    this.publishedAt = new Date();
  }

  /**
   * Submit the course for moderation review.
   * Clears any previous rejection notes so the reviewer starts fresh.
   */
  submitForReview(): void {
    this.status = CourseStatus.UNDER_REVIEW;
    this.isPublished = false;
    this.rejectionNotes = null;
  }

  /**
   * Approve a course under review and publish it.
   */
  approve(): void {
    this.publish();
    this.rejectionNotes = null;
  }

  /**
   * Reject a course under review, optionally recording reviewer notes.
   */
  reject(notes?: string | null): void {
    this.status = CourseStatus.REJECTED;
    this.isPublished = false;
    this.rejectionNotes = notes ?? null;
  }
}
