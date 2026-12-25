import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { InjectQueue, Processor, WorkerHost } from '@nestjs/bullmq';
import { Queue, Job } from 'bullmq';
import { EventEmitter2 } from '@nestjs/event-emitter';

export const CREDENTIAL_ISSUANCE_QUEUE = 'credential-issuance';

export interface CredentialIssuanceJobData {
  studentId: string;
  courseId: string;
  certificateId?: string;
  rewardAmount?: number;
  attempts?: number;
}

export interface CredentialIssuanceResult {
  jobId: string;
  status: 'queued';
}

/**
 * Persistent retry queue for certificate/reward issuance when the Soroban RPC
 * node is unavailable. Jobs are retried with exponential backoff and processed
 * once the RPC recovers; the student is notified on successful deferred issuance.
 */
@Injectable()
export class CredentialIssuanceQueueService implements OnModuleDestroy {
  private readonly logger = new Logger(CredentialIssuanceQueueService.name);

  constructor(
    @InjectQueue(CREDENTIAL_ISSUANCE_QUEUE)
    private readonly queue: Queue<CredentialIssuanceJobData>,
    private readonly events: EventEmitter2,
  ) {}

  /**
   * Enqueue a certificate/reward issuance for deferred processing.
   * Returns the job id so the caller can respond with 202 Accepted.
   */
  async enqueueIssuance(
    data: CredentialIssuanceJobData,
  ): Promise<CredentialIssuanceResult> {
    const job = await this.queue.add('issue-credential', data, {
      attempts: 10,
      backoff: { type: 'exponential', delay: 5_000 },
      removeOnComplete: { age: 24 * 3600, count: 1000 },
      removeOnFail: { age: 7 * 24 * 3600 },
    });

    this.logger.warn(
      `Soroban RPC unavailable — queued credential issuance job ${job.id} for student ${data.studentId}`,
    );

    return { jobId: String(job.id), status: 'queued' };
  }

  async getJobStatus(jobId: string): Promise<string | null> {
    const job = await this.queue.getJob(jobId);
    if (!job) {
      return null;
    }
    return (await job.getState()) as string;
  }

  async onModuleDestroy(): Promise<void> {
    await this.queue.close();
  }
}

/**
 * BullMQ processor that retries failed issuances and processes them once the
 * Soroban RPC recovers. Emits a notification event so the student is informed
 * when the credential is finally issued.
 */
@Processor(CREDENTIAL_ISSUANCE_QUEUE)
export class CredentialIssuanceProcessor extends WorkerHost {
  private readonly logger = new Logger(CredentialIssuanceProcessor.name);

  constructor(private readonly events: EventEmitter2) {
    super();
  }

  async process(job: Job<CredentialIssuanceJobData>): Promise<void> {
    const { studentId, courseId, certificateId, rewardAmount } = job.data;

    try {
      // Delegate actual on-chain issuance to the Stellar service via event.
      // The listener throws if the Soroban RPC is still unreachable, causing
      // BullMQ to retry with exponential backoff until recovery.
      await this.events.emitAsync('stellar.credential.issue', {
        studentId,
        courseId,
        certificateId,
        rewardAmount,
      });

      this.logger.log(
        `Deferred credential issuance job ${job.id} completed for student ${studentId}`,
      );

      // Notify the student via email/push once the credential is issued.
      await this.events.emitAsync('student.credential.issued', {
        studentId,
        courseId,
        certificateId,
        deferred: true,
      });
    } catch (error) {
      this.logger.warn(
        `Credential issuance job ${job.id} failed (attempt ${job.attemptsMade + 1}): ${(error as Error).message}`,
      );
      throw error;
    }
  }
}
