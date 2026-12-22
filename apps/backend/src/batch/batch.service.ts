import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, LessThan } from 'typeorm';
import { BatchJob, BatchJobType } from './batch-job.entity';
import { UsersService } from '../users/users.service';
import { CoursesService } from '../courses/courses.service';
import { EnrollmentsService } from '../enrollments/enrollments.service';
import { EmailService } from '../email/email.service';
import { JobsService } from '../jobs/jobs.service';
import { JobQueueService } from '../jobs/job-queue.service';
import { JobStatus, JobType } from '../jobs/job.entity';

export interface BatchPayloadItem {
  action: string;
  userId?: string;
  courseId?: string;
  role?: string;
  [key: string]: unknown;
}

interface BatchResultEntry {
  id: string;
}

const CHUNK_SIZE = 5;
const STUCK_TIMEOUT_MS = 30 * 60 * 1000;

@Injectable()
export class BatchService implements OnModuleInit {
  private readonly logger = new Logger(BatchService.name);

  constructor(
    @InjectRepository(BatchJob) private jobRepo: Repository<BatchJob>,
    private usersService: UsersService,
    private coursesService: CoursesService,
    private enrollmentsService: EnrollmentsService,
    private emailService: EmailService,
    private jobsService: JobsService,
    private jobQueueService: JobQueueService,
  ) {}

  onModuleInit() {
    void this.recoverStuckJobs().catch((error: unknown) => {
      this.logger.error(
        'Failed to recover stuck batch jobs',
        error instanceof Error ? error.stack : String(error),
      );
    });
  }

  private async recoverStuckJobs(): Promise<void> {
    const cutoff = new Date(Date.now() - STUCK_TIMEOUT_MS);
    const result = await this.jobRepo.update(
      { status: 'processing', startedAt: LessThan(cutoff) },
      { status: 'pending', startedAt: null },
    );
    if (result.affected) {
      this.logger.warn(`Recovered ${result.affected} stuck batch job(s)`);
    }
  }

  async createUserBatch(payload: BatchPayloadItem[], createdById: string): Promise<BatchJob> {
    const job = await this.jobRepo.save(
      this.jobRepo.create({ type: 'users', payload, totalItems: payload.length, createdById }),
    );
    setImmediate(() => this.processUserBatch(job.id));
    return job;
  }

  async createCourseBatch(payload: BatchPayloadItem[], createdById: string): Promise<BatchJob> {
    const job = await this.jobRepo.save(
      this.jobRepo.create({ type: 'courses', payload, totalItems: payload.length, createdById }),
    );
    setImmediate(() => this.processCourseBatch(job.id));
    return job;
  }

  async createEnrollmentBatch(
    payload: BatchPayloadItem[],
    createdById: string,
  ): Promise<BatchJob> {
    const job = await this.jobRepo.save(
      this.jobRepo.create({
        type: 'enrollments',
        payload,
        totalItems: payload.length,
        createdById,
      }),
    );

    const asyncJob = await this.jobsService.createJob({
      type: JobType.BATCH_ENROLLMENT,
      payload: { batchJobId: job.id, createdById },
    });

    await this.jobQueueService.enqueue(JobType.BATCH_ENROLLMENT, asyncJob.id, {
      batchJobId: job.id,
    });

    return job;
  }

  /**
   * Entry point invoked by the BullMQ worker for `batch_enrollment` jobs.
   * Transitions the async Job record pending -> running -> completed/failed.
   */
  async runEnrollmentBatchJob(asyncJobId: string, batchJobId: string): Promise<void> {
    await this.jobsService.updateStatus(asyncJobId, JobStatus.RUNNING);

    try {
      await this.processEnrollmentBatch(batchJobId);
      const batchJob = await this.jobRepo.findOne({ where: { id: batchJobId } });
      if (!batchJob) {
        throw new Error(`Batch job ${batchJobId} not found`);
      }

      if (batchJob.status === 'failed') {
        await this.jobsService.updateStatus(asyncJobId, JobStatus.FAILED, {
          error: 'All batch enrollment items failed',
          errors: batchJob.errors,
        });
        return;
      }

      await this.jobsService.updateStatus(asyncJobId, JobStatus.COMPLETED, {
        batchJobId,
        processedItems: batchJob.processedItems,
        failedItems: batchJob.failedItems,
        results: batchJob.results,
        errors: batchJob.errors,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `Batch enrollment job ${batchJobId} failed: ${message}`,
        err instanceof Error ? err.stack : undefined,
      );
      await this.jobsService.updateStatus(asyncJobId, JobStatus.FAILED, {
        error: message,
      });
      throw err;
    }
  }

  async getJobStatus(jobId: string): Promise<BatchJob> {
    const job = await this.jobRepo.findOne({ where: { id: jobId } });
    if (!job) throw new NotFoundException('Batch job not found');
    return job;
  }

  async listJobs(type?: string): Promise<BatchJob[]> {
    const where = type ? { type: type as BatchJobType } : undefined;
    return this.jobRepo.find({ where, order: { createdAt: 'DESC' }, take: 100 });
  }

  async markJobFailed(jobId: string, failedReason: string): Promise<void> {
    await this.jobRepo.update(jobId, {
      status: 'failed',
      errors: [{ error: failedReason }],
    });
  }

  async processUserBatch(jobId: string): Promise<void> {
    const job = await this.jobRepo.findOne({ where: { id: jobId } });
    if (!job) return;

    await this.jobRepo.update(jobId, { status: 'processing', startedAt: new Date() });

    const results: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    let index = 0;

    const processChunk = async (): Promise<void> => {
      const chunkLimit = Math.min(index + CHUNK_SIZE, job.payload.length);

      for (; index < chunkLimit; index++) {
        const item = job.payload[index];
        try {
          const { action, userId, ...data } = item as BatchPayloadItem;
          let result: BatchResultEntry;

          if (action === 'update' && userId) {
            result = await this.usersService.update(userId, data as Record<string, unknown>);
          } else if (action === 'ban' && userId) {
            result = await this.usersService.banUser(userId, true);
          } else if (action === 'unban' && userId) {
            result = await this.usersService.banUser(userId, false);
          } else if (action === 'changeRole' && userId) {
            result = await this.usersService.changeRole(userId, (data.role as string) ?? '');
          } else if (action === 'delete' && userId) {
            result = await this.usersService.softDelete(userId);
          } else {
            throw new Error(`Unknown action: ${action}`);
          }

          results.push({ userId, action, success: true, result: { id: result.id } });
        } catch (err: unknown) {
          errors.push({ item, error: err instanceof Error ? err.message : 'Unknown error' });
        }
      }

      await this.jobRepo.update(jobId, {
        processedItems: results.length,
        failedItems: errors.length,
      } as any);

      if (index < job.payload.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await processChunk();
      } else {
        await this.jobRepo.update(jobId, {
          status: errors.length === job.totalItems ? 'failed' : 'completed',
          results: results as BatchJob['results'],
          errors: errors as BatchJob['errors'],
          processedItems: results.length,
          failedItems: errors.length,
          startedAt: null,
        } as any);
      }
    };

    await processChunk();
  }

  async processCourseBatch(jobId: string): Promise<void> {
    const job = await this.jobRepo.findOne({ where: { id: jobId } });
    if (!job) return;

    await this.jobRepo.update(jobId, { status: 'processing', startedAt: new Date() });

    const results: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    let index = 0;

    const processChunk = async (): Promise<void> => {
      const chunkLimit = Math.min(index + CHUNK_SIZE, job.payload.length);

      for (; index < chunkLimit; index++) {
        const item = job.payload[index];
        try {
          const { action, courseId, ...data } = item as BatchPayloadItem;
          let result: BatchResultEntry;

          if (action === 'update' && courseId) {
            result = await this.coursesService.update(courseId, data as Record<string, unknown>);
          } else if (action === 'delete' && courseId) {
            result = await this.coursesService.delete(courseId);
          } else if (action === 'create') {
            result = await this.coursesService.create(data as Record<string, unknown>);
          } else {
            throw new Error(`Unknown action: ${action}`);
          }

          results.push({ courseId: result.id, action, success: true });
        } catch (err: unknown) {
          errors.push({ item, error: err instanceof Error ? err.message : 'Unknown error' });
        }
      }

      await this.jobRepo.update(jobId, {
        processedItems: results.length,
        failedItems: errors.length,
      } as any);

      if (index < job.payload.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await processChunk();
      } else {
        await this.jobRepo.update(jobId, {
          status: errors.length === job.totalItems ? 'failed' : 'completed',
          results: results as BatchJob['results'],
          errors: errors as BatchJob['errors'],
          processedItems: results.length,
          failedItems: errors.length,
          startedAt: null,
        } as any);
      }
    };

    await processChunk();
  }

  async processEnrollmentBatch(jobId: string): Promise<void> {
    const job = await this.jobRepo.findOne({ where: { id: jobId } });
    if (!job) return;

    await this.jobRepo.update(jobId, { status: 'processing', startedAt: new Date() });

    const results: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    let index = 0;

    const processChunk = async (): Promise<void> => {
      const chunkLimit = Math.min(index + CHUNK_SIZE, job.payload.length);

      for (; index < chunkLimit; index++) {
        const item = job.payload[index];
        try {
          const { userId, courseId } = item as BatchPayloadItem;
          if (!userId || !courseId) {
            throw new Error('Both userId and courseId are required');
          }

          const enrollment = await this.enrollmentsService.enroll(userId, courseId);
          results.push({
            userId,
            courseId,
            success: true,
            enrollmentId: (enrollment as { id?: string })?.id,
          });
        } catch (err: unknown) {
          errors.push({
            userId: (item as BatchPayloadItem).userId,
            courseId: (item as BatchPayloadItem).courseId,
            error: err instanceof Error ? err.message : 'Unknown error',
          });
        }
      }

      await this.jobRepo.update(jobId, {
        processedItems: results.length,
        failedItems: errors.length,
      } as any);

      if (index < job.payload.length) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        await processChunk();
      } else {
        await this.jobRepo.update(jobId, {
          status: errors.length === job.totalItems ? 'failed' : 'completed',
          results: results as BatchJob['results'],
          errors: errors as BatchJob['errors'],
          processedItems: results.length,
          failedItems: errors.length,
          startedAt: null,
        } as any);

        await this.notifyBatchCompletion(job, results.length, errors.length);
      }
    };

    await processChunk();
  }

  private async notifyBatchCompletion(
    job: BatchJob,
    succeeded: number,
    failed: number,
  ): Promise<void> {
    try {
      const submitter = await this.usersService.findOne(job.createdById);
      const email = (submitter as { email?: string } | null)?.email;
      if (!email) {
        this.logger.warn(`No email found for batch job submitter ${job.createdById}`);
        return;
      }

      await this.emailService.sendMail({
        to: email,
        subject: 'Batch enrollment job completed',
        text:
          `Your batch enrollment job ${job.id} has completed.\n` +
          `Total: ${job.totalItems}, Succeeded: ${succeeded}, Failed: ${failed}.`,
      });
    } catch (err: unknown) {
      this.logger.error(
        `Failed to send completion notification for batch job ${job.id}`,
        err instanceof Error ? err.stack : String(err),
      );
    }
  }
}
