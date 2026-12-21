import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  JoinColumn,
  Unique,
} from 'typeorm';
import { Course } from './course.entity';

@Entity('course_prerequisites')
@Unique(['courseId', 'prerequisiteId'])
export class CoursePrerequisite {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  courseId: string;

  // Why: deleting a course removes prerequisite relationships to cascade cleanup.
  @ManyToOne(() => Course, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'courseId' })
  course: Course;

  @Column()
  prerequisiteId: string;

  // Why: deleting a prerequisite course removes its references to maintain referential integrity.
  @ManyToOne(() => Course, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'prerequisiteId' })
  prerequisite: Course;

  // Why: allows enrollment when a configurable percentage of prerequisites is met
  // instead of requiring all of them (0–100, defaults to 100 = all required).
  @Column({ type: 'smallint', default: 100 })
  requiredPct: number;

  @CreateDateColumn()
  createdAt: Date;
}