import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Unique,
} from 'typeorm';
import { User } from '../users/user.entity';
import { Course } from '../courses/course.entity';

export enum EnrollmentStatus {
  ACTIVE = 'active',
  COMPLETED = 'completed',
  DROPPED = 'dropped',
}

@Entity('enrollments')
@Unique(['userId', 'courseId'])
export class Enrollment {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  // Why: enrollments belong to a user; deleting the user removes their course enrollments.
  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Column()
  courseId: string;

  // Why: if a course is deleted, all enrollments in it are removed to prevent orphan records.
  @ManyToOne(() => Course, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'courseId' })
  course: Course;

  @CreateDateColumn()
  enrolledAt: Date;

  @Column({ nullable: true, type: 'timestamp' })
  completedAt: Date | null;

  /** The course version number the student enrolled on. Null = pre-versioning. */
  @Column({ nullable: true, type: 'int' })
  enrolledVersionNumber: number | null;

  /**
   * Soroban transaction hash recorded when the enrollment was confirmed on-chain.
   * Null if the on-chain call was not attempted or is pending.
   */
  @Column({ nullable: true, type: 'varchar', length: 64 })
  transactionHash: string | null;

  /** Enrollment status: ACTIVE, COMPLETED, or DROPPED */
  @Column({ type: 'enum', enum: EnrollmentStatus, default: EnrollmentStatus.ACTIVE })
  status: EnrollmentStatus;

  /**
   * Referral code applied to this enrollment's purchase, if any.
   * Null when no referral discount was used. Used to prevent the
   * first-purchase referral discount from being applied more than once.
   */
  @Column({ nullable: true, type: 'varchar', length: 32 })
  referralCode: string | null;

  /**
   * Pre-computed course progress percentage (0-100).
   * Updated whenever a lesson is marked complete or incomplete so that
   * GET /progress can read it directly without counting lessons.
   */
  @Column({ type: 'smallint', default: 0 })
  progressPct: number;
}
