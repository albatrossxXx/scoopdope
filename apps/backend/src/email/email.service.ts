import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThanOrEqual, IsNull } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { OnEvent } from '@nestjs/event-emitter';
import * as nodemailer from 'nodemailer';
import * as crypto from 'crypto';
import { Client } from 'pg';
import { EmailQueue, EmailStatus } from './email-queue.entity';
import { EmailPreference } from './email-preference.entity';
import { emailTemplates } from './email.templates';

const MAX_ATTEMPTS = 3;
const RETRY_DELAYS = [60, 300, 900]; // seconds
const DEFAULT_LOCALE = 'en';
const SUPPORTED_LOCALES = ['en', 'es'];

@Injectable()
export class EmailService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(EmailService.name);
  private transporter: nodemailer.Transporter;
  private processing = false;
  private pgClient: Client | null = null;
  private safetyTimer: NodeJS.Timeout | null = null;

  constructor(
    @InjectRepository(EmailQueue) private queueRepo: Repository<EmailQueue>,
    @InjectRepository(EmailPreference) private prefRepo: Repository<EmailPreference>,
    private config: ConfigService,
  ) {}

  onModuleInit() {
    this.transporter = nodemailer.createTransport({
      host: this.config.get<string>('mail.host'),
      port: this.config.get<number>('mail.port'),
      secure: this.config.get<boolean>('mail.secure'),
      auth: { user: this.config.get<string>('mail.user'), pass: this.config.get<string>('mail.pass') },
    });

    // Set up PostgreSQL LISTEN/NOTIFY for instant queue processing
    void this.setupPgListener();

    // Safety fallback — process any missed notifications every 60s
    this.safetyTimer = setInterval(() => this.processQueue(), 60_000);
  }

  onModuleDestroy() {
    if (this.safetyTimer) clearInterval(this.safetyTimer);
    if (this.pgClient) {
      this.pgClient.removeAllListeners('notification');
      this.pgClient.end().catch(() => {});
    }
  }

  private async setupPgListener() {
    try {
      this.pgClient = new Client({
        host: this.config.get<string>('database.host'),
        port: this.config.get<number>('database.port'),
        user: this.config.get<string>('database.username'),
        password: this.config.get<string>('database.password'),
        database: this.config.get<string>('database.name'),
      });
      await this.pgClient.connect();
      await this.pgClient.query('LISTEN email_queue_notify');
      this.pgClient.on('notification', () => {
        this.processQueue();
      });
      this.pgClient.on('error', (err) => {
        this.logger.error('PG LISTEN client error — reconnecting in 10s', err.message);
        this.pgClient?.end().catch(() => {});
        this.pgClient = null;
        setTimeout(() => this.setupPgListener(), 10_000);
      });
      this.logger.log('PostgreSQL LISTEN/NOTIFY listener established');
    } catch (err: unknown) {
      const errorMessage = err instanceof Error ? err.message : 'Unknown error';
      this.logger.error('Failed to set up PG listener — will retry in 10s', errorMessage);
      setTimeout(() => this.setupPgListener(), 10_000);
    }
  }

  private async getOrCreatePrefs(userId: string): Promise<EmailPreference> {
    let prefs = await this.prefRepo.findOne({ where: { userId } });
    if (!prefs) {
      prefs = this.prefRepo.create({ userId, unsubscribeToken: crypto.randomUUID() });
      prefs = await this.prefRepo.save(prefs);
    }
    return prefs;
  }

  /**
   * Returns the user's preferred locale (from the users table via the
   * preference record or the supplied locale), normalized to a supported
   * template locale with English fallback.
   */
  async getPreferredLocale(userId: string, locale?: string | null): Promise<string> {
    return this.resolveUserLocale(userId, locale);
  }

  private unsubscribeUrl(token: string) {
    return `${this.config.get('frontend.url')}/email/unsubscribe?token=${token}`;
  }

  /**
   * Normalizes a locale to a supported template locale, falling back to English.
   */
  private resolveLocale(locale?: string | null): string {
    if (!locale) return DEFAULT_LOCALE;
    const base = locale.toLowerCase().split(/[-_]/)[0];
    return SUPPORTED_LOCALES.includes(base) ? base : DEFAULT_LOCALE;
  }

  /**
   * Resolves the locale for a user: explicit payload locale wins, otherwise
   * the user's stored preferred_locale, otherwise English.
   */
  private async resolveUserLocale(userId: string, locale?: string | null): Promise<string> {
    if (locale) return this.resolveLocale(locale);
    try {
      const prefs = await this.getOrCreatePrefs(userId);
      const preferred = (prefs as EmailPreference & { preferredLocale?: string | null }).preferredLocale;
      return this.resolveLocale(preferred);
    } catch {
      return DEFAULT_LOCALE;
    }
  }

  async enqueue(to: string, subject: string, html: string): Promise<void> {
    await this.queueRepo.save(this.queueRepo.create({ to, subject, html }));
    // Notify the listener so it processes immediately
    this.notifyPg();
    setImmediate(() => this.processQueue());
  }

  async sendApplicationReceived(data: {
    userEmail: string;
    userName: string;
    locale?: string;
  }): Promise<void> {
    const template = emailTemplates.applicationReceived({
      ...data,
      locale: this.resolveLocale(data.locale),
    });
    await this.enqueue(data.userEmail, template.subject, template.html);
  }

  async sendApplicationApproved(data: {
    userEmail: string;
    userName: string;
    locale?: string;
  }): Promise<void> {
    const template = emailTemplates.applicationApproved({
      ...data,
      locale: this.resolveLocale(data.locale),
    });
    await this.enqueue(data.userEmail, template.subject, template.html);
  }

  async sendApplicationRejected(data: {
    userEmail: string;
    userName: string;
    locale?: string;
    reason?: string | null;
    adminNote?: string | null;
  }): Promise<void> {
    const template = emailTemplates.applicationRejected({
      userEmail: data.userEmail,
      userName: data.userName,
      reason: data.reason ?? data.adminNote ?? null,
      locale: this.resolveLocale(data.locale),
    });
    await this.enqueue(data.userEmail, template.subject, template.html);
  }

  async sendWaitlistConfirmation(data: {
    userEmail: string;
    userName: string;
    position: number;
    locale?: string;
  }): Promise<void> {
    const template = emailTemplates.waitlistConfirmation({
      ...data,
      locale: this.resolveLocale(data.locale),
    });
    await this.enqueue(data.userEmail, template.subject, template.html);
  }

  async sendInstructorApplicationSlaReminder(
    adminEmail: string,
    applicationSummary: {
      applicationId: string;
      applicantName: string;
      applicantEmail: string;
      ageDays: number;
      submittedAt: Date;
    },
    locale = 'en',
  ): Promise<void> {
    const template = emailTemplates.instructorApplicationSlaReminder({
      applicationId: applicationSummary.applicationId,
      applicantName: applicationSummary.applicantName,
      applicantEmail: applicationSummary.applicantEmail,
      ageDays: applicationSummary.ageDays,
      submittedAt: applicationSummary.submittedAt,
      reviewUrl: `${this.config.get('frontend.url')}/admin/instructor-applications/${applicationSummary.applicationId}`,
      locale,
    });
    await this.enqueue(adminEmail, template.subject, template.html);
  }

  async sendInstructorApplicationSlaEscalation(
    seniorAdminEmail: string,
    applicationSummary: {
      applicationId: string;
      applicantName: string;
      applicantEmail: string;
      ageDays: number;
      submittedAt: Date;
    },
    locale = 'en',
  ): Promise<void> {
    const template = emailTemplates.instructorApplicationSlaEscalation({
      applicationId: applicationSummary.applicationId,
      applicantName: applicationSummary.applicantName,
      applicantEmail: applicationSummary.applicantEmail,
      ageDays: applicationSummary.ageDays,
      submittedAt: applicationSummary.submittedAt,
      reviewUrl: `${this.config.get('frontend.url')}/admin/instructor-applications/${applicationSummary.applicationId}`,
      locale,
    });
    await this.enqueue(seniorAdminEmail, template.subject, template.html);
  }

  private async notifyPg() {
    if (!this.pgClient) return;
    try {
      await this.pgClient.query("SELECT pg_notify('email_queue_notify', '')");
    } catch {
      // non-critical; the safety fallback will pick it up
    }
  }

  async processQueue(): Promise<void> {
    if (this.processing) return;
    this.processing = true;
    try {
      const now = new Date();
      const jobs = await this.queueRepo.find({
        where: [
          { status: EmailStatus.PENDING, nextRetryAt: IsNull() },
          { status: EmailStatus.PENDING, nextRetryAt: LessThanOrEqual(now) },
        ],
        take: 10,
        order: { createdAt: 'ASC' },
      });

      for (const job of jobs) {
        await this.sendJob(job);
      }
    } finally {
      this.processing = false;
    }
  }

  private async sendJob(job: EmailQueue): Promise<void> {
    job.attempts += 1;
    try {
      if (!this.config.get<boolean>('mail.enabled')) {
        this.logger.log(`[DEV] Email to ${job.to}: ${job.subject}`);
      } else {
        await this.transporter.sendMail({
          from: this.config.get<string>('mail.from'),
          to: job.to,
          subject: job.subject,
          html: job.html,
        });
      }
      job.status = EmailStatus.SENT;
    } catch (err: unknown) {
      job.lastError = err instanceof Error ? err.message : 'Unknown error';
      if (job.attempts >= MAX_ATTEMPTS) {
        job.status = EmailStatus.FAILED;
      } else {
        const delaySec = RETRY_DELAYS[job.attempts - 1] ?? 900;
        job.nextRetryAt = new Date(Date.now() + delaySec * 1000);
      }
    }
    await this.queueRepo.save(job);
  }

  // --- Event listeners ---

  @OnEvent('user.registered')
  async onUserRegistered(payload: { userId: string; userEmail: string; userName: string; verificationToken: string; locale?: string }) {
    const verificationUrl = `${this.config.get('frontend.url')}/auth/verify?token=${payload.verificationToken}`;
    const logoUrl = this.config.get<string>('email.logoUrl');
    
    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.welcome({
      userName: payload.userName,
      verificationUrl,
      logo: logoUrl,
      locale,
    });
    
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('password.reset.requested')
  async onPasswordResetRequested(payload: { userId: string; userEmail: string; userName: string; resetToken: string; expiresIn?: string; locale?: string }) {
    const resetUrl = `${this.config.get('frontend.url')}/auth/reset-password?token=${payload.resetToken}`;
    const logoUrl = this.config.get<string>('email.logoUrl');
    const expiresIn = payload.expiresIn || '1 hour';
    
    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.passwordReset({
      userName: payload.userName,
      resetUrl,
      expiresIn,
      logo: logoUrl,
      locale,
    });
    
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('account.locked')
  async onAccountLocked(payload: {
    userId: string;
    userEmail: string;
    userName: string;
    unlockToken: string;
    lockedUntil?: string;
    locale?: string;
  }) {
    const unlockUrl = `${this.config.get('frontend.url')}/auth/unlock-account?token=${payload.unlockToken}`;
    const logoUrl = this.config.get<string>('email.logoUrl');

    const tpl = emailTemplates.accountLocked({
      userName: payload.userName,
      unlockUrl,
      lockedUntil: payload.lockedUntil,
      logo: logoUrl,
      locale: payload.locale ?? 'en',
    });

    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('enrollment.created')
  async onEnrollment(payload: { userId: string; courseId: string; userEmail: string; userName: string; courseTitle: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.enrollment) return;

    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.enrollment({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      courseUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('waitlist.enrolled')
  async onWaitlistEnrolled(payload: {
    userId: string;
    courseId: string;
    userEmail: string;
    userName: string;
    courseTitle: string;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.enrollment) return;

    const tpl = emailTemplates.enrollment({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      courseUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale: payload.locale ?? 'en',
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('enrollment.completed')
  async onCompletion(payload: { userId: string; courseId: string; userEmail: string; userName: string; courseTitle: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.completion) return;

    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.completion({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      credentialUrl: `${this.config.get('frontend.url')}/credentials`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('credential.issued')
  async onCredentialIssued(payload: { userId: string; userEmail: string; userName: string; courseTitle: string; txHash: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.credentialIssued) return;

    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.credentialIssued({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      txHash: payload.txHash,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('certificate.issued')
  async onCertificateIssued(payload: { userId: string; userEmail: string; userName: string; courseTitle: string; certificateId: string; txHash: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.credentialIssued) return;

    const logoUrl = this.config.get<string>('email.logoUrl');
    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.certificateIssued({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      certificateUrl: `${this.config.get('frontend.url')}/certificates/${payload.certificateId}`,
      txHash: payload.txHash,
      logo: logoUrl,
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('reward.earned')
  async onRewardEarned(payload: { userId: string; userEmail: string; userName: string; amount: number; courseTitle: string; txHash: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.rewardEarned) return;

    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.rewardEarned({
      userName: payload.userName,
      amount: payload.amount,
      courseTitle: payload.courseTitle,
      txHash: payload.txHash,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  @OnEvent('module.unlocked')
  async onModuleUnlocked(payload: { userId: string; userEmail: string; userName: string; courseId: string; courseTitle: string; moduleTitle: string; locale?: string }) {
    const prefs = await this.getOrCreatePrefs(payload.userId);
    if (prefs.unsubscribedAll || !prefs.enrollment) return;

    const locale = await this.resolveUserLocale(payload.userId, payload.locale);
    const tpl = emailTemplates.moduleUnlocked({
      userName: payload.userName,
      courseTitle: payload.courseTitle,
      moduleTitle: payload.moduleTitle,
      courseUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.userEmail, tpl.subject, tpl.html);
  }

  // --- Q&A notifications ---

  @OnEvent('qa.question.created')
  async onQuestionCreated(payload: {
    instructorId: string;
    instructorEmail: string;
    instructorName: string;
    learnerName: string;
    courseId: string;
    courseTitle: string;
    lessonId: string;
    lessonTitle: string;
    questionId: string;
    questionBody: string;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.instructorId);
    if (prefs.unsubscribedAll || !prefs.qa) return;

    const locale = await this.resolveUserLocale(payload.instructorId, payload.locale);
    const tpl = emailTemplates.questionPosted({
      instructorName: payload.instructorName,
      learnerName: payload.learnerName,
      courseTitle: payload.courseTitle,
      lessonTitle: payload.lessonTitle,
      questionBody: payload.questionBody,
      questionUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}/lessons/${payload.lessonId}#question-${payload.questionId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.instructorEmail, tpl.subject, tpl.html);
  }

  @OnEvent('qa.answer.created')
  async onAnswerCreated(payload: {
    authorId: string;
    authorEmail: string;
    authorName: string;
    answererName: string;
    courseId: string;
    courseTitle: string;
    lessonId: string;
    lessonTitle: string;
    questionId: string;
    questionBody: string;
    answerBody: string;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.authorId);
    if (prefs.unsubscribedAll || !prefs.qa) return;

    const locale = await this.resolveUserLocale(payload.authorId, payload.locale);
    const tpl = emailTemplates.questionAnswered({
      authorName: payload.authorName,
      answererName: payload.answererName,
      courseTitle: payload.courseTitle,
      lessonTitle: payload.lessonTitle,
      questionBody: payload.questionBody,
      answerBody: payload.answerBody,
      questionUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}/lessons/${payload.lessonId}#question-${payload.questionId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.authorEmail, tpl.subject, tpl.html);
  }

  // --- Moderation notifications ---

  @OnEvent('course.submitted_for_review')
  async onCourseSubmittedForReview(payload: {
    adminId: string;
    adminEmail: string;
    adminName: string;
    instructorName: string;
    courseId: string;
    courseTitle: string;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.adminId);
    if (prefs.unsubscribedAll || !prefs.moderation) return;

    const locale = await this.resolveUserLocale(payload.adminId, payload.locale);
    const tpl = emailTemplates.courseSubmittedForReview({
      adminName: payload.adminName,
      instructorName: payload.instructorName,
      courseTitle: payload.courseTitle,
      reviewUrl: `${this.config.get('frontend.url')}/admin/courses/${payload.courseId}/review`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.adminEmail, tpl.subject, tpl.html);
  }

  @OnEvent('course.approved')
  async onCourseApproved(payload: {
    instructorId: string;
    instructorEmail: string;
    instructorName: string;
    courseId: string;
    courseTitle: string;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.instructorId);
    if (prefs.unsubscribedAll || !prefs.moderation) return;

    const locale = await this.resolveUserLocale(payload.instructorId, payload.locale);
    const tpl = emailTemplates.courseApproved({
      instructorName: payload.instructorName,
      courseTitle: payload.courseTitle,
      courseUrl: `${this.config.get('frontend.url')}/courses/${payload.courseId}`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.instructorEmail, tpl.subject, tpl.html);
  }

  @OnEvent('course.rejected')
  async onCourseRejected(payload: {
    instructorId: string;
    instructorEmail: string;
    instructorName: string;
    courseId: string;
    courseTitle: string;
    rejectionNotes?: string | null;
    locale?: string;
  }) {
    const prefs = await this.getOrCreatePrefs(payload.instructorId);
    if (prefs.unsubscribedAll || !prefs.moderation) return;

    const locale = await this.resolveUserLocale(payload.instructorId, payload.locale);
    const tpl = emailTemplates.courseRejected({
      instructorName: payload.instructorName,
      courseTitle: payload.courseTitle,
      rejectionNotes: payload.rejectionNotes ?? null,
      editUrl: `${this.config.get('frontend.url')}/instructor/courses/${payload.courseId}/edit`,
      unsubscribeUrl: this.unsubscribeUrl(prefs.unsubscribeToken),
      locale,
    });
    await this.enqueue(payload.instructorEmail, tpl.subject, tpl.html);
  }

  // --- Preferences management ---

  async getPreferences(userId: string) {
    return this.getOrCreatePrefs(userId);
  }

  async updatePreferences(userId: string, updates: Partial<Pick<EmailPreference, 'enrollment' | 'completion' | 'credentialIssued' | 'marketing' | 'qa' | 'moderation'>>) {
    const prefs = await this.getOrCreatePrefs(userId);
    Object.assign(prefs, updates);
    return this.prefRepo.save(prefs);
  }

  async unsubscribeByToken(token: string): Promise<void> {
    const prefs = await this.prefRepo.findOne({ where: { unsubscribeToken: token } });
    if (!prefs) return;
    prefs.unsubscribedAll = true;
    await this.prefRepo.save(prefs);
  }
}

// Exported for unit testing of locale resolution behaviour.
export const __testing = {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
};
