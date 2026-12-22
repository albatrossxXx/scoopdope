import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Progress } from '../progress/progress.entity';
import { Lesson } from '../courses/lesson.entity';
import { Course } from '../courses/course.entity';
import { CourseInstructor } from '../courses/course-instructor.entity';
import { VideoEvent } from './video-event.entity';
import { StudySession } from '../study-sessions/study-session.entity';
import { InstructorAnalyticsService } from './instructor-analytics.service';
import { InstructorAnalyticsController } from './instructor-analytics.controller';

@Module({
  imports: [
    TypeOrmModule.forFeature([
      Enrollment,
      Progress,
      Lesson,
      Course,
      CourseInstructor,
      VideoEvent,
      StudySession,
    ]),
  ],
  providers: [InstructorAnalyticsService],
  controllers: [InstructorAnalyticsController],
  exports: [InstructorAnalyticsService],
})
export class InstructorAnalyticsModule {}