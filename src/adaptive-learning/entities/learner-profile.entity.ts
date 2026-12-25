import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum PreferredDifficulty {
  BEGINNER = 'beginner',
  INTERMEDIATE = 'intermediate',
  ADVANCED = 'advanced',
}

@Entity('learner_profiles')
export class LearnerProfile {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index({ unique: true })
  @Column({ type: 'uuid', name: 'user_id' })
  userId: string;

  @Column({
    type: 'integer',
    name: 'avg_lesson_time_seconds',
    default: 0,
  })
  avgLessonTimeSeconds: number;

  @Column({
    type: 'numeric',
    precision: 5,
    scale: 2,
    name: 'avg_quiz_score',
    default: 0,
  })
  avgQuizScore: number;

  @Column({
    type: 'enum',
    enum: PreferredDifficulty,
    name: 'preferred_difficulty',
    default: PreferredDifficulty.BEGINNER,
  })
  preferredDifficulty: PreferredDifficulty;

  @Column({
    type: 'jsonb',
    name: 'topic_affinity_scores',
    default: () => "'{}'::jsonb",
  })
  topicAffinityScores: Record<string, number>;

  @CreateDateColumn({ name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt: Date;
}
