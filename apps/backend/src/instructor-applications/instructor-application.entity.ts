import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  ManyToOne,
  JoinColumn,
} from 'typeorm';
import { User } from '../users/user.entity';

export type ApplicationStatus = 'pending' | 'approved' | 'rejected';

export type SlaStatus = 'on_track' | 'at_risk' | 'breached';

export const SLA_REMINDER_DAYS = 7;
export const SLA_ESCALATION_DAYS = 14;

@Entity('instructor_applications')
export class InstructorApplication {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'userId' })
  user: User;

  @Column({ type: 'text' })
  bio: string;

  @Column({ type: 'text' })
  expertise: string;

  @Column({ type: 'text' })
  motivation: string;

  @Column({ nullable: true, type: 'varchar' })
  linkedinUrl: string | null;

  @Column({ nullable: true, type: 'varchar' })
  portfolioUrl: string | null;

  /** Link to sample content (e.g. lesson outline, video, article) */
  @Column({ nullable: true, type: 'varchar' })
  sampleContentUrl: string | null;

  /** Instructor has accepted the instructor agreement */
  @Column({ default: false })
  agreementAccepted: boolean;

  @Column({ type: 'varchar', default: 'pending' })
  status: ApplicationStatus;

  @Column({ type: 'varchar', default: 'en' })
  locale: string;

  @Column({ nullable: true, type: 'text' })
  adminNote: string | null;

  /** Reason provided by admin when rejecting the application */
  @Column({ nullable: true, type: 'text' })
  rejectionReason: string | null;

  @Column({ nullable: true })
  reviewedBy: string | null;

  @Column({ nullable: true, type: 'timestamp' })
  reviewedAt: Date | null;

  /** When the application was submitted for review (used for SLA tracking) */
  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  submittedAt: Date;

  /** Deadline by which the application should be reviewed (submittedAt + 7 days) */
  @Column({ nullable: true, type: 'timestamp' })
  slaBreachAt: Date | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  /** Whole days elapsed since the application was submitted */
  get ageDays(): number {
    const submitted = this.submittedAt ?? this.createdAt;
    if (!submitted) {
      return 0;
    }
    const submittedMs = new Date(submitted).getTime();
    const diffMs = Date.now() - submittedMs;
    return Math.max(0, Math.floor(diffMs / (24 * 60 * 60 * 1000)));
  }

  /** SLA status derived from the application age */
  get slaStatus(): SlaStatus {
    const age = this.ageDays;
    if (age >= 14) {
      return 'breached';
    }
    if (age >= 7) {
      return 'at_risk';
    }
    return 'on_track';
  }
}