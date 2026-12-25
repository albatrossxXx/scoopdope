import {
  Injectable,
  Logger,
  BadRequestException,
  NotFoundException,
  ConflictException,
  InternalServerErrorException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Not, IsNull, In, MoreThanOrEqual } from 'typeorm';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { OnEvent } from '@nestjs/event-emitter';
import { Certificate } from './certificate.entity';
import { Enrollment } from '../enrollments/enrollment.entity';
import { Progress } from '../progress/progress.entity';
import { CourseModule } from '../courses/course-module.entity';
import { Lesson } from '../courses/lesson.entity';
import { LearningPath } from '../learning-paths/learning-path.entity';
import { StellarService } from '../stellar/stellar.service';
import { JobsService } from '../jobs/jobs.service';
import { JobType } from '../jobs/job.entity';
import { redactErrorMessage, redactStackTrace } from '../common/utils/log-redactor';
import * as crypto from 'crypto';

/** Certificate type used for learning-path-level credentials. */
export const LEARNING_PATH_CERTIFICATE_TYPE = 'learning_path';

/** Distinct template identifier for learning-path certificates. */
export const LEARNING_PATH_CERTIFICATE_TEMPLATE = 'learning-path-completion-v1';

/** Shape returned by GET /v1/certificates/:id/verify */
export interface CertificateVerificationResult {
  verified: boolean;
  revoked: boolean;
  status: 'valid' | 'invalid' | 'revoked';
  certificateId: string;
  studentId: string;
  studentName: string;
  courseId: string;
  courseName: string;
  certificateHash: string;
  issuedAt: string;
  transactionHash: string | null;
  stellarTransactionUrl: string | null;
  onChain: {
    found: boolean;
    successful: boolean | null;
    ledgerTimestamp: string | null;
  };
}

@Injectable()
export class CertificatesService {
  private readonly logger = new Logger(CertificatesService.name);

  constructor(
    @InjectRepository(Certificate)
    private certificatesRepository: Repository<Certificate>,
    @InjectRepository(Enrollment)
    private enrollmentsRepository: Repository<Enrollment>,
    @InjectRepository(LearningPath)
    private learningPathsRepository: Repository<LearningPath>,
    private stellarService: StellarService,
    private readonly configService: ConfigService = new ConfigService(),
    private readonly jobsService: JobsService = new JobsService(),
    private readonly eventEmitter: EventEmitter2 = new EventEmitter2(),
  ) {}

  // ── Event-driven trigger ──────────────────────────────────────────────────

  /**
   * Automatically issues a certificate when a student reaches 100% progress.
   * Listens on both `course.completed` (canonical domain event) and the legacy
   * `progress.completed` alias — both are emitted by ProgressService.
   * Errors are swallowed here so a certificate failure never rolls back the
   * progress record.
   */
  @OnEvent('course.completed')
  @OnEvent('progress.completed')
  async handleProgressCompleted(payload: {
    userId: string;
    courseId: string;
    stellarPublicKey: string;
    courseName: string;
  }): Promise<void> {
    try {
      await this.issueCertificate(payload.userId, payload.courseId);
      this.logger.log(
        `Certificate auto-issued for user=${payload.userId} course=${payload.courseId}`,
      );
    } catch (err: unknown) {
      // ConflictException = already issued — treat as success
      if (err instanceof ConflictException) return;
      this.logger.error(
        `Auto-issuance failed for user=${payload.userId} course=${payload.courseId}: ${redactErrorMessage(err)}`,
        redactStackTrace(err),
      );
    }
  }

  /**
   * Issues a learning-path-level certificate once every course in the path
   * has been completed. Idempotent: throws ConflictException if a path
   * certificate already exists for this user.
   *
   * The certificate is stored with a distinct `certificateType` and
   * `templateId` so it can be rendered differently from course certificates.
   */
  async issueLearningPathCertificate(
    userId: string,
    learningPathId: string,
  ): Promise<Certificate> {
    const learningPath = await this.learningPathsRepository.findOne({
      where: { id: learningPathId },
      relations: ['courses'],
    });

    if (!learningPath) {
      throw new NotFoundException('Learning path not found');
    }

    // Idempotency check — one path certificate per user per path
    const existing = await this.certificatesRepository.findOne({
      where: {
        userId,
        learningPathId,
        certificateType: LEARNING_PATH_CERTIFICATE_TYPE,
      },
    });

    if (existing) {
      throw new ConflictException(
        'Certificate already issued for this learning path',
      );
    }

    const certificateHash = this.generateLearningPathCertificateHash(
      userId,
      learningPathId,
    );

    const certificate = await this.certificatesRepository.save(
      this.certificatesRepository.create({
        userId,
        courseId: null,
        learningPathId,
        certificateType: LEARNING_PATH_CERTIFICATE_TYPE,
        templateId: LEARNING_PATH_CERTIFICATE_TEMPLATE,
        certificateHash,
        status: 'pending',
      }),
    );

    const enrollment = await this.enrollmentsRepository.findOne({
      where: { userId },
      relations: ['user'],
    });
    const recipientPublicKey = enrollment?.user?.stellarPublicKey;

    if (!recipientPublicKey) {
      this.logger.warn(
        `User ${userId} has no stellarPublicKey — learning path certificate stored off-chain only`,
      );
      certificate.status = 'minted';
      return this.certificatesRepository.save(certificate);
    }

    try {
      const txHash = await this.stellarService.mintCertificateNFT(
        recipientPublicKey,
        certificateHash,
        learningPath.title ?? learningPathId,
      );

      certificate.stellarTransactionId = txHash;
      certificate.status = 'minted';
      await this.certificatesRepository.save(certificate);

      this.logger.log(
        `Learning path certificate minted on-chain — user=${userId} path=${learningPathId} tx=${txHash}`,
      );
    } catch (error: unknown) {
      const errorMessage = redactErrorMessage(error);
      this.logger.error(
        `On-chain learning path certificate minting failed for user=${userId} path=${learningPathId}: ${errorMessage}`,
        redactStackTrace(error),
      );

      await this.certificatesRepository.remove(certificate).catch((removeErr) =>
        this.logger.error(
          `Failed to remove pending learning path certificate: ${redactErrorMessage(removeErr)}`,
        ),
      );

      throw new InternalServerErrorException({
        message:
          'Failed to mint learning path certificate on the Stellar network. Please try again.',
        detail: errorMessage,
      });
    }

    return this.toCertificateResponse(certificate);
  }

  // ── Core issuance ─────────────────────────────────────────────────────────

  /**
   * Validates that a certificate may be issued for the given user/course and
   * returns the enrollment plus the deterministic certificate hash.
   *
   * Guards:
   *  1. Enrollment must exist AND the course must be fully completed
   *  2. No duplicate — throws ConflictException if one already exists
   */
  private async validateCertificateIssuance(
    userId: string,
    courseId: string,
  ): Promise<{ enrollment: Enrollment; certificateHash: string }> {
    // 1. Verify the enrollment exists and the course has been completed
    const enrollment = await this.enrollmentsRepository.findOne({
      where: { userId, courseId },
      relations: ['user', 'course'],
    });

    if (!enrollment) {
      throw new BadRequestException(
        'Enrollment not found or course not yet completed',
      );
    }

    const hasCompletedAllLessons = await this.hasCompletedAllCourseLessons(userId, courseId);
    if (!enrollment.completedAt && !hasCompletedAllLessons) {
      throw new BadRequestException(
        'Course is not fully completed; all lessons must be marked complete before issuing a certificate',
      );
    }

    if (!hasCompletedAllLessons) {
      throw new BadRequestException(
        'Course is not fully completed; all lessons must be marked complete before issuing a certificate',
      );
    }

    // 2. Idempotency check — prevent double issuance
    const existing = await this.certificatesRepository.findOne({
      where: { userId, courseId },
    });

    if (existing) {
      throw new ConflictException('Certificate already issued for this course');
    }

    // 3. Deterministic hash: same inputs always produce the same hash,
    //    which means concurrent duplicate requests hash to the same value
    //    and the DB unique constraint on (userId, courseId) blocks the second.
    const certificateHash = this.generateCertificateHash(userId, courseId);

    return { enrollment, certificateHash };
  }

  /**
   * Enqueues an asynchronous certificate issuance job and returns its job ID.
   * Validation and idempotency checks run synchronously before enqueueing so
   * callers get immediate feedback on invalid or duplicate requests.
   */
  async enqueueCertificateIssuance(
    userId: string,
    courseId: string,
  ): Promise<{ jobId: string }> {
    await this.validateCertificateIssuance(userId, courseId);

    const job = await this.jobsService.createJob(JobType.CERTIFICATE_ISSUE, {
      userId,
      courseId,
    });

    await this.jobsService.enqueue(job.id, JobType.CERTIFICATE_ISSUE, {
      userId,
      courseId,
    });

    this.logger.log(
      `Certificate issuance enqueued — job=${job.id} user=${userId} course=${courseId}`,
    );

    return { jobId: job.id };
  }

  /**
   * BullMQ processor entry point for `certificate_issue` jobs.
   * Transitions the job pending → running → completed (with the certificate in
   * `result`) or failed (with error detail on Stellar failure).
   */
  async processCertificateIssuanceJob(
    jobId: string,
    payload: { userId: string; courseId: string },
  ): Promise<Certificate> {
    const { userId, courseId } = payload;

    await this.jobsService.updateStatus(jobId, 'running');

    try {
      const certificate = await this.issueCertificate(userId, courseId);
      await this.jobsService.updateStatus(jobId, 'completed', {
        result: this.toCertificateResponse(certificate),
      });
      return certificate;
    } catch (error: unknown) {
      const errorMessage = redactErrorMessage(error);
      await this.jobsService.updateStatus(jobId, 'failed', {
        error: errorMessage,
      });
      throw error;
    }
  }

  /**
   * Issues an on-chain certificate for a completed course.
   *
   * Guards:
   *  1. Enrollment must exist AND completedAt must be set (course finished)
   *  2. No duplicate — throws ConflictException if one already exists
   *  3. Row is saved as 'pending' first; on-chain failure removes it so the
   *     database is never left in an inconsistent state
   */
  async issueCertificate(userId: string, courseId: string): Promise<Certificate> {
    const { enrollment, certificateHash } =
      await this.validateCertificateIssuance(userId, courseId);

    // 4. Persist as 'pending' so we have a record even if the RPC call hangs
    const certificate = await this.certificatesRepository.save(
      this.certificatesRepository.create({
        userId,
        courseId,
        certificateHash,
        status: 'pending',
      }),
    );

    // 5. Invoke the Soroban certificate contract
    const recipientPublicKey = enrollment.user?.stellarPublicKey;
    const courseTitle = enrollment.course?.title ?? courseId;

    if (!recipientPublicKey) {
      // No Stellar key on the user — skip on-chain, mark as minted off-chain
      this.logger.warn(
        `User ${userId} has no stellarPublicKey — certificate stored off-chain only`,
      );
      certificate.status = 'minted';
      const savedOffChain = await this.certificatesRepository.save(certificate);
      this.emitCertificateEvent('certificate.issued', {
        certificateId: savedOffChain.id,
        userId,
        courseId,
        certificateHash,
        recipientPublicKey: null,
        transactionHash: null,
        onChain: false,
      });
      return savedOffChain;
    }

    try {
      const txHash = await this.stellarService.mintCertificateNFT(
        recipientPublicKey,
        certificateHash,
        courseTitle,
      );

      certificate.stellarTransactionId = txHash;
      certificate.status = 'minted';
      await this.certificatesRepository.save(certificate);

      this.logger.log(
        `Certificate minted on-chain — user=${userId} course=${courseId} tx=${txHash}`,
      );

      this.emitCertificateEvent('certificate.issued', {
        certificateId: certificate.id,
        userId,
        courseId,
        certificateHash,
        recipientPublicKey,
        transactionHash: txHash,
        onChain: true,
      });
    } catch (error: unknown) {
      const errorMessage = redactErrorMessage(error);
      this.logger.error(
        `On-chain certificate minting failed for user=${userId} course=${courseId}: ${errorMessage}`,
        redactStackTrace(error),
      );

      // Roll back the pending row so we don't leave a ghost record
      await this.certificatesRepository.remove(certificate).catch((removeErr) =>
        this.logger.error(`Failed to remove pending certificate: ${redactErrorMessage(removeErr)}`),
      );

      throw new InternalServerErrorException({
        message:
          'Failed to mint certificate on the Stellar network. Please try again.',
        detail: errorMessage,
      });
    }

    return this.toCertificateResponse(certificate);
  }

  // ── Verification endpoint logic ───────────────────────────────────────────

  /**
   * Verifies a certificate by its database ID.
   *
   * Steps:
   *  1. Load the certificate row
   *  2. If a stellarTransactionId is present, query Horizon to confirm the
   *     transaction exists and was successful
   *  3. Return a structured payload combining the DB record and network result
   */
  async verifyById(id: string): Promise<CertificateVerificationResult> {
    const cert = await this.findCertificateByIdentifier(id);

    if (!cert) {
      throw new NotFoundException('Certificate not found');
    }

    const revoked = Boolean(cert.revokedAt);

    let onChain: CertificateVerificationResult['onChain'] = {
      found: false,
      successful: null,
      ledgerTimestamp: null,
    };

    if (cert.stellarTransactionId) {
      try {
        const txRecords = await this.stellarService.getTransactions(
          cert.userId,
          200,
        );

        const match = (txRecords as Array<{ hash: string; successful: boolean; createdAt: string }>)
          .find((tx) => tx.hash === cert.stellarTransactionId);

        if (match) {
          onChain = {
            found: true,
            successful: match.successful,
            ledgerTimestamp: match.createdAt,
          };
        }
      } catch (err: unknown) {
        this.logger.warn(`Horizon lookup failed during verification: ${redactErrorMessage(err)}`);
      }
    }

    const dbVerified = cert.status === 'minted' || cert.status === 'verified';
    const blockchainVerified = !cert.stellarTransactionId || (onChain.found ? onChain.successful === true : true);
    const verified = !revoked && dbVerified && blockchainVerified;
    const status: CertificateVerificationResult['status'] = revoked
      ? 'revoked'
      : verified
        ? 'valid'
        : 'invalid';

    return {
      verified,
      revoked,
      status,
      certificateId: cert.id,
      studentId: cert.userId,
      studentName: cert.user?.username || cert.user?.email || cert.userId,
      courseId: cert.courseId,
      courseName: cert.course?.title || cert.courseId,
      certificateHash: cert.certificateHash,
      issuedAt: cert.issuedAt.toISOString(),
      transactionHash: cert.stellarTransactionId ?? null,
      stellarTransactionUrl: cert.stellarTransactionId
        ? this.buildStellarTransactionUrl(cert.stellarTransactionId)
        : null,
      onChain,
    };
  }

  // ── Read methods ──────────────────────────────────────────────────────────

  async getCertificate(id: string): Promise<Certificate> {
    const cert = await this.certificatesRepository.findOne({ where: { id } });
    if (!cert) throw new NotFoundException('Certificate not found');
    return cert;
  }

  async getCertificateWithRelations(id: string): Promise<Certificate> {
    const cert = await this.certificatesRepository.findOne({
      where: { id },
      relations: ['user', 'course'],
    });
    if (!cert) throw new NotFoundException('Certificate not found');
    return cert;
  }

  /**
   * Persists the cached PDF object URL on the certificate row so subsequent
   * downloads reuse the stored file instead of regenerating it.
   */
  async setCertificatePdfUrl(id: string, pdfUrl: string): Promise<void> {
    await this.certificatesRepository.update({ id }, { pdfUrl });
  }

  async getUserCertificates(userId: string): Promise<Certificate[]> {
    return this.certificatesRepository.find({
      where: { userId },
      relations: ['course'],
      order: { issuedAt: 'DESC' },
    });
  }

  /**
   * Returns all certificates belonging to a user, including course and
   * learning-path relations. Used by the GDPR data export to serialise the
   * user's certificates into a JSON file.
   */
  async findByUser(userId: string): Promise<Certificate[]> {
    return this.certificatesRepository.find({
      where: { userId },
      relations: ['course', 'learningPath'],
      order: { issuedAt: 'DESC' },
    });
  }

  /** Legacy hash-based verification — kept for backwards compatibility */
  async verifyCertificate(
    certificateHash: string,
  ): Promise<{ valid: boolean; certificate?: Certificate }> {
    const cert = await this.certificatesRepository.findOne({
      where: { certificateHash },
      relations: ['user', 'course'],
    });

    if (!cert) return { valid: false };

    if (cert.revokedAt) {
      throw new HttpException(
        {
          valid: false,
          reason: 'revoked',
          revokedAt: cert.revokedAt,
        },
        HttpStatus.GONE,
      );
    }

    return {
      valid: cert.status === 'minted' || cert.status === 'verified',
      certificate: cert,
    };
  }

  // ── Helpers ───────────────────────────────────────────────────────────────

  private async findCertificateByIdentifier(identifier: string): Promise<Certificate | null> {
    const record = await this.certificatesRepository.findOne({
      where: [{ id: identifier }, { stellarTransactionId: identifier }, { certificateHash: identifier }],
      relations: ['user', 'course'],
    });

    if (record) {
      return record;
    }

    return null;
  }

  private buildStellarTransactionUrl(transactionHash: string): string {
    const network = this.configService?.get<string>('stellar.network') || 'testnet';
    const baseUrl =
      network === 'mainnet'
        ? 'https://horizon.stellar.org/transactions'
        : 'https://horizon-testnet.stellar.org/transactions';

    return `${baseUrl}/${transactionHash}`;
  }

  /**
   * Deterministic hash: same userId + courseId always produce the same value.
   * This is intentional — if two concurrent requests race through the
   * idempotency check, the DB unique constraint on (userId, courseId) will
   * reject the second INSERT cleanly.
   */
  private generateCertificateHash(userId: string, courseId: string): string {
    return crypto
      .createHash('sha256')
      .update(`${userId}:${courseId}`)
      .digest('hex');
  }

  /**
   * Deterministic hash for learning-path certificates. The `learning_path`
   * prefix keeps these hashes disjoint from course certificate hashes.
   */
  private generateLearningPathCertificateHash(
    userId: string,
    learningPathId: string,
  ): string {
    return crypto
      .createHash('sha256')
      .update(`learning_path:${userId}:${learningPathId}`)
      .digest('hex');
  }

  private async hasCompletedAllCourseLessons(userId: string, courseId: string): Promise<boolean> {
    const modules = await this.courseModuleRepository.find({
      where: { courseId },
      select: ['id'],
    });

    if (modules.length === 0) {
      return false;
    }

    const moduleIds = modules.map((module) => module.id);
    const lessons = await this.lessonRepository.find({
      where: { moduleId: In(moduleIds) },
      select: ['id'],
    });

    if (lessons.length === 0) {
      return false;
    }

    const completedLessons = await this.progressRepository.find({
      where: {
        userId,
        courseId,
        lessonId: In(lessons.map((lesson) => lesson.id)),
        progressPct: MoreThanOrEqual(100),
      },
      select: ['lessonId'],
    });

    const completedLessonIds = new Set(
      completedLessons
        .map((progressRow) => progressRow.lessonId)
        .filter((lessonId): lessonId is string => Boolean(lessonId)),
    );

    return lessons.every((lesson) => completedLessonIds.has(lesson.id));
  }

  /**
   * Emits a domain event describing the outcome of a certificate issuance so
   * observers (e.g. the E2E suite) can confirm the certificate contract was
   * invoked without reaching into private state. Emission failures are logged
   * and never break issuance.
   */
  private emitCertificateEvent(
    event: string,
    payload: {
      certificateId: string;
      userId: string;
      courseId: string;
      certificateHash: string;
      recipientPublicKey: string | null;
      transactionHash: string | null;
      onChain: boolean;
    },
  ): void {
    try {
      this.eventEmitter.emit(event, payload);
    } catch (err: unknown) {
      this.logger.warn(
        `Failed to emit ${event} for certificate=${payload.certificateId}: ${redactErrorMessage(err)}`,
      );
    }
  }

  private toCertificateResponse(certificate: Certificate): Certificate & {
    txHash: string | null;
    stellarExplorerUrl: string | null;
  } {
    const txHash = certificate.stellarTransactionId ?? null;
    return {
      ...certificate,
      txHash,
      stellarExplorerUrl: txHash ? this.stellarService.getTransactionExplorerUrl(txHash) : null,
    };
  }
}
