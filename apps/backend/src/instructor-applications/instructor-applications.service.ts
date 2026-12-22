import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Cron } from '@nestjs/schedule';
import { ConfigService } from '@nestjs/config';
import { Repository } from 'typeorm';
import { InstructorApplication } from './instructor-application.entity';
import { UsersService } from '../users/users.service';
import { EmailService } from '../email/email.service';
import {
  CreateInstructorApplicationDto,
  ReviewApplicationDto,
} from './dto/instructor-application.dto';

export const SLA_REMINDER_DAYS = 7;
export const SLA_ESCALATION_DAYS = 14;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

export type SlaStatus = 'ok' | 'breached' | 'escalated';

export interface InstructorApplicationWithSla extends InstructorApplication {
  ageDays: number;
  slaStatus: SlaStatus;
}

@Injectable()
export class InstructorApplicationsService {
  private readonly logger = new Logger(InstructorApplicationsService.name);

  constructor(
    @InjectRepository(InstructorApplication)
    private readonly repo: Repository<InstructorApplication>,
    private readonly usersService: UsersService,
    private readonly eventEmitter: EventEmitter2,
    private readonly emailService: EmailService,
    private readonly configService: ConfigService,
  ) {}

  async apply(userId: string, dto: CreateInstructorApplicationDto, acceptLanguage = 'en') {
    if (!dto.agreementAccepted) {
      throw new BadRequestException('You must accept the instructor agreement');
    }

    const existing = await this.repo.findOne({ where: { userId, status: 'pending' } });
    if (existing) {
      throw new ConflictException('You already have a pending application');
    }

    const user = await this.usersService.findById(userId);
    if (!user) throw new NotFoundException('User not found');
    if (user.role === 'instructor') {
      throw new ConflictException('You are already an instructor');
    }

    const locale = acceptLanguage.split(',')[0].trim().split('-')[0].toLowerCase();
    const submittedAt = new Date();
    const slaBreachAt = new Date(
      submittedAt.getTime() + SLA_REMINDER_DAYS * MS_PER_DAY,
    );
    const application = this.repo.create({
      ...dto,
      userId,
      status: 'pending',
      rejectionReason: null,
      reviewedBy: null,
      reviewedAt: null,
      submittedAt,
      slaBreachAt,
      locale: ['en', 'es', 'fr', 'ar'].includes(locale) ? locale : 'en',
    });
    const savedApplication = await this.repo.save(application);

    // Notify admins of the new application.
    this.eventEmitter.emit('application.submitted', {
      applicationId: savedApplication.id,
      userId,
      userEmail: user.email,
      userName: user.username || user.email,
      bio: savedApplication.bio,
      qualifications: savedApplication.qualifications,
      motivation: savedApplication.motivation,
      sampleContentUrl: savedApplication.sampleContentUrl,
      locale: savedApplication.locale,
    });
    this.eventEmitter.emit('admin.notification', {
      type: 'instructor_application_submitted',
      applicationId: savedApplication.id,
      userId,
      userEmail: user.email,
      userName: user.username || user.email,
      message: `New instructor application from ${user.username || user.email}`,
    });

    return savedApplication;
  }

  findMyApplication(userId: string) {
    return this.repo.findOne({
      where: { userId },
      order: { createdAt: 'DESC' },
    });
  }

  async findAll(status?: string): Promise<InstructorApplicationWithSla[]> {
    const where = status ? { status: status as any } : {};
    const applications = await this.repo.find({
      where,
      relations: ['user'],
      order: { createdAt: 'DESC' },
    });
    const now = new Date();
    return applications.map((application) => this.withSlaInfo(application, now));
  }

  private withSlaInfo(
    application: InstructorApplication,
    now: Date,
  ): InstructorApplicationWithSla {
    const ageDays = this.getAgeDays(application, now);
    let slaStatus: SlaStatus = 'ok';
    if (application.status === 'pending') {
      if (ageDays >= SLA_ESCALATION_DAYS) {
        slaStatus = 'escalated';
      } else if (ageDays >= SLA_REMINDER_DAYS) {
        slaStatus = 'breached';
      }
    }
    return { ...application, ageDays, slaStatus };
  }

  private getAgeDays(application: InstructorApplication, now: Date): number {
    const submittedAt = application.submittedAt ?? application.createdAt;
    if (!submittedAt) return 0;
    const submitted = new Date(submittedAt).getTime();
    return Math.max(0, Math.floor((now.getTime() - submitted) / MS_PER_DAY));
  }

  /**
   * Daily SLA check. Runs at 09:00 every day and sends reminder emails for
   * pending applications older than 7 days, escalating at 14 days.
   */
  @Cron('0 9 * * *')
  async handleSlaCheckCron(): Promise<void> {
    if (this.isCronDisabled()) {
      return;
    }
    await this.runSlaCheck(new Date());
  }

  private isCronDisabled(): boolean {
    const flag = this.configService?.get<string | boolean>('DISABLE_CRON');
    return flag === true || flag === 'true' || flag === '1';
  }

  /**
   * Testable SLA check that accepts an injected date.
   */
  async runSlaCheck(now: Date = new Date()): Promise<{
    reminded: number;
    escalated: number;
  }> {
    const pending = await this.repo.find({
      where: { status: 'pending' },
      relations: ['user'],
    });

    const reminderRecipients = this.getAdminList('SLA_REMINDER_ADMINS');
    const escalationRecipients = this.getAdminList('SLA_ESCALATION_ADMINS');

    let reminded = 0;
    let escalated = 0;

    for (const application of pending) {
      const ageDays = this.getAgeDays(application, now);
      if (ageDays < SLA_REMINDER_DAYS) continue;

      const applicantName =
        application.user?.username || application.user?.email || application.userId;

      if (ageDays >= SLA_ESCALATION_DAYS) {
        if (escalationRecipients.length > 0) {
          await this.sendEmailSafely(() =>
            this.emailService.sendApplicationSlaEscalation(
              escalationRecipients,
              application.id,
              applicantName,
              ageDays,
            ),
          );
        }
        escalated += 1;
      }

      if (reminderRecipients.length > 0) {
        await this.sendEmailSafely(() =>
          this.emailService.sendApplicationSlaReminder(
            reminderRecipients,
            application.id,
            applicantName,
            ageDays,
          ),
        );
      }
      reminded += 1;
    }

    if (reminded > 0 || escalated > 0) {
      this.logger.log(
        `SLA check complete: ${reminded} reminder(s), ${escalated} escalation(s)`,
      );
    }

    return { reminded, escalated };
  }

  private getAdminList(key: string): string[] {
    const raw = this.configService?.get<string>(key);
    if (!raw) return [];
    return raw
      .split(',')
      .map((email) => email.trim())
      .filter((email) => email.length > 0);
  }

  async approve(id: string, adminId: string) {
    const application = await this.repo.findOne({ where: { id }, relations: ['user'] });
    if (!application) throw new NotFoundException('Application not found');
    if (application.status !== 'pending') {
      throw new BadRequestException('Application has already been reviewed');
    }

    application.status = 'approved';
    application.rejectionReason = null;
    application.reviewedBy = adminId;
    application.reviewedAt = new Date();

    const reviewedApplication = await this.repo.save(application);

    // Assign the INSTRUCTOR role so the user can create courses immediately.
    await this.usersService.update(application.userId, {
      role: 'instructor',
      isVerified: true,
    });

    await this.sendEmailSafely(() =>
      this.emailService.sendApplicationApproved(
        application.user.email,
        application.user.username || application.user.email,
        application.locale || 'en',
      ),
    );

    this.eventEmitter.emit('application.approved', {
      applicationId: reviewedApplication.id,
      userId: application.userId,
      userEmail: application.user.email,
      userName: application.user.username || application.user.email,
      locale: application.locale || 'en',
    });

    return reviewedApplication;
  }

  async reject(id: string, adminId: string, reason: string) {
    if (!reason || !reason.trim()) {
      throw new BadRequestException('A rejection reason is required');
    }

    const application = await this.repo.findOne({ where: { id }, relations: ['user'] });
    if (!application) throw new NotFoundException('Application not found');
    if (application.status !== 'pending') {
      throw new BadRequestException('Application has already been reviewed');
    }

    application.status = 'rejected';
    application.rejectionReason = reason.trim();
    application.reviewedBy = adminId;
    application.reviewedAt = new Date();

    const reviewedApplication = await this.repo.save(application);

    await this.sendEmailSafely(() =>
      this.emailService.sendApplicationRejected(
        application.user.email,
        application.user.username || application.user.email,
        application.locale || 'en',
        application.rejectionReason as string,
      ),
    );

    this.eventEmitter.emit('application.rejected', {
      applicationId: reviewedApplication.id,
      userId: application.userId,
      userEmail: application.user.email,
      userName: application.user.username || application.user.email,
      locale: application.locale || 'en',
      reason: application.rejectionReason,
    });

    return reviewedApplication;
  }

  async review(id: string, adminId: string, dto: ReviewApplicationDto) {
    if (dto.status === 'approved') {
      return this.approve(id, adminId);
    }
    return this.reject(id, adminId, dto.adminNote ?? '');
  }

  private async sendEmailSafely(send: () => Promise<unknown>): Promise<void> {
    try {
      await send();
    } catch (error) {
      this.logger.error(
        `Failed to send instructor application email: ${(error as Error).message}`,
      );
    }
  }
}
