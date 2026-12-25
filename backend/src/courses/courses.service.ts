import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Course } from './entities/course.entity';
import { MailService } from '../mail/mail.service';

export const REJECTION_REASON_MIN_LENGTH = 1;
export const REJECTION_REASON_MAX_LENGTH = 1000;

export class CourseRejectedEvent {
  constructor(
    public readonly courseId: string,
    public readonly courseTitle: string,
    public readonly instructorEmail: string,
    public readonly rejectionReason: string,
  ) {}
}

@Injectable()
export class CoursesService {
  constructor(
    @InjectRepository(Course)
    private readonly courseRepository: Repository<Course>,
    private readonly mailService: MailService,
  ) {}

  async findOne(id: string): Promise<Course> {
    const course = await this.courseRepository.findOne({ where: { id } });
    if (!course) {
      throw new NotFoundException(`Course ${id} not found`);
    }
    return course;
  }

  async updateStatus(
    id: string,
    status: string,
    rejectionReason?: string,
  ): Promise<Course> {
    const course = await this.findOne(id);

    if (status === 'rejected') {
      const reason = (rejectionReason ?? '').trim();
      if (
        reason.length < REJECTION_REASON_MIN_LENGTH ||
        reason.length > REJECTION_REASON_MAX_LENGTH
      ) {
        throw new BadRequestException(
          `rejection_reason is required when status is 'rejected' and must be between ${REJECTION_REASON_MIN_LENGTH} and ${REJECTION_REASON_MAX_LENGTH} characters`,
        );
      }
      course.rejectionReason = reason;
    } else {
      course.rejectionReason = null;
    }

    course.status = status;
    const saved = await this.courseRepository.save(course);

    if (status === 'rejected' && saved.rejectionReason) {
      const event = new CourseRejectedEvent(
        saved.id,
        saved.title,
        saved.instructor?.email,
        saved.rejectionReason,
      );
      await this.handleCourseRejected(event);
    }

    return saved;
  }

  private async handleCourseRejected(event: CourseRejectedEvent): Promise<void> {
    if (!event.instructorEmail) {
      return;
    }
    await this.mailService.sendCourseRejectedEmail({
      to: event.instructorEmail,
      courseTitle: event.courseTitle,
      rejectionReason: event.rejectionReason,
    });
  }
}
