import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  ManyToOne,
  OneToMany,
  JoinColumn,
} from 'typeorm';
import { Course } from './course.entity';
import { Lesson } from './lesson.entity';

@Entity('course_modules')
export class CourseModule {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column()
  courseId: string;

  // Why: deleting a course removes all its modules to prevent orphan content.
  @ManyToOne(() => Course, (course) => course.modules, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'courseId' })
  course: Course;

  // Why: ORM-level cascade ensures lessons are persisted when module is added.
  // Why: the lessons relation is also loaded during module reorder so that
  // lesson globalOrder indices can be recomputed atomically per module.
  @OneToMany(() => Lesson, (lesson) => lesson.module, { cascade: true })
  lessons: Lesson[];

  @Column()
  title: string;

  @Column({ default: 0 })
  order: number;

  // Why: nullable timestamp drives drip-content gating. A null value means the
  // module is available immediately; a future value locks the module (and its
  // lessons/quizzes) until that moment and is surfaced as lock metadata in the
  // course structure response.
  @Column({ type: 'timestamp', nullable: true })
  releaseDate: Date | null;

  @CreateDateColumn()
  createdAt: Date;
}