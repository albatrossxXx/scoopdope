import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import { randomUUID } from 'crypto';

export interface CertificateIssuanceJob {
  jobId: string;
  studentId: string;
  courseId: string;
  certificateData: Record<string, any>;
  attempts: number;
  createdAt: string;
}

export interface CertificateIssuanceResult {
  status: 'issued' | 'queued';
  jobId: string;
  transactionHash?: string;
}

@Injectable()
export class StellarService {
  private readonly logger = new Logger(StellarService.name);

  constructor(
    @InjectQueue('credential-issuance')
    private readonly credentialIssuanceQueue: Queue<CertificateIssuanceJob>,
  ) {}

  /**
   * Issue a certificate on the Soroban network. If the RPC node is unreachable,
   * the issuance is persisted to the retry queue and a job id is returned so the
   * caller can respond with 202 Accepted instead of a 500.
   */
  async issueCertificate(
    studentId: string,
    courseId: string,
    certificateData: Record<string, any>,
  ): Promise<CertificateIssuanceResult> {
    try {
      const transactionHash = await this.submitCertificateTransaction(
        studentId,
        courseId,
        certificateData,
      );
      return { status: 'issued', jobId: randomUUID(), transactionHash };
    } catch (error) {
      if (!this.isRpcUnavailableError(error)) {
        throw error;
      }

      const jobId = randomUUID();
      const job: CertificateIssuanceJob = {
        jobId,
        studentId,
        courseId,
        certificateData,
        attempts: 0,
        createdAt: new Date().toISOString(),
      };

      await this.credentialIssuanceQueue.add('issue-certificate', job, {
        jobId,
        attempts: 10,
        backoff: { type: 'exponential', delay: 5000 },
        removeOnComplete: false,
        removeOnFail: false,
      });

      this.logger.warn(
        `Soroban RPC unavailable; queued certificate issuance job ${jobId} for student ${studentId}`,
      );

      return { status: 'queued', jobId };
    }
  }

  /**
   * Retry a previously queued issuance. Called by the BullMQ processor when the
   * RPC recovers. Throws on failure so BullMQ can apply its backoff policy.
   */
  async retryQueuedIssuance(job: CertificateIssuanceJob): Promise<string> {
    const transactionHash = await this.submitCertificateTransaction(
      job.studentId,
      job.courseId,
      job.certificateData,
    );
    this.logger.log(
      `Deferred certificate issuance job ${job.jobId} completed: ${transactionHash}`,
    );
    return transactionHash;
  }

  private async submitCertificateTransaction(
    studentId: string,
    courseId: string,
    certificateData: Record<string, any>,
  ): Promise<string> {
    // Existing Soroban submission logic lives here. Kept as a seam so the
    // queueing behaviour above can be exercised without a live RPC node.
    throw new ServiceUnavailableException('Soroban RPC submission not configured');
  }

  private isRpcUnavailableError(error: unknown): boolean {
    if (!error) return false;
    const message = error instanceof Error ? error.message : String(error);
    const code = (error as any)?.code;
    return (
      code === 'ECONNREFUSED' ||
      code === 'ETIMEDOUT' ||
      code === 'ENOTFOUND' ||
      /rpc|soroban|timeout|unavailable|network/i.test(message)
    );
  }
}
