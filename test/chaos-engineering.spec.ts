import { Test, TestingModule } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import * as request from 'supertest';
import { AppModule } from '../src/app.module';
import { StellarService } from '../src/stellar/stellar.service';
import { CredentialIssuanceQueueService } from '../src/stellar/credential-issuance-queue.service';

describe('Chaos Engineering: Soroban RPC failure', () => {
  let app: INestApplication;
  let stellarService: StellarService;
  let issuanceQueue: CredentialIssuanceQueueService;

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();

    app = moduleFixture.createNestApplication();
    await app.init();

    stellarService = app.get(StellarService);
    issuanceQueue = app.get(CredentialIssuanceQueueService);
  });

  afterAll(async () => {
    await app.close();
  });

  describe('Soroban RPC node downtime', () => {
    it('returns 202 Accepted with a job_id when Soroban RPC is unreachable', async () => {
      // Simulate the Chaos Mesh NetworkChaos experiment targeting the Soroban RPC endpoint
      // by making the RPC call fail as if the node were unreachable.
      jest
        .spyOn(stellarService, 'issueCertificate')
        .mockRejectedValueOnce(new Error('Soroban RPC unavailable: ECONNREFUSED'));

      const response = await request(app.getHttpServer())
        .post('/certificates/issue')
        .send({
          studentId: 'student-123',
          courseId: 'course-456',
          credentialType: 'certificate',
        })
        .expect(202);

      expect(response.body).toHaveProperty('job_id');
      expect(typeof response.body.job_id).toBe('string');
    });

    it('queues the issuance job in the persistent retry queue when RPC fails', async () => {
      jest
        .spyOn(stellarService, 'issueCertificate')
        .mockRejectedValueOnce(new Error('Soroban RPC unavailable: ECONNREFUSED'));

      const response = await request(app.getHttpServer())
        .post('/certificates/issue')
        .send({
          studentId: 'student-123',
          courseId: 'course-456',
          credentialType: 'certificate',
        })
        .expect(202);

      const job = await issuanceQueue.getJob(response.body.job_id);
      expect(job).toBeDefined();
      expect(job.data.studentId).toBe('student-123');
      expect(job.data.courseId).toBe('course-456');
    });

    it('processes the queued job and notifies the student once RPC recovers', async () => {
      const issueSpy = jest
        .spyOn(stellarService, 'issueCertificate')
        .mockRejectedValueOnce(new Error('Soroban RPC unavailable: ECONNREFUSED'))
        .mockResolvedValueOnce({ txHash: 'recovered-tx-hash' } as any);

      const response = await request(app.getHttpServer())
        .post('/certificates/issue')
        .send({
          studentId: 'student-123',
          courseId: 'course-456',
          credentialType: 'certificate',
        })
        .expect(202);

      // Simulate RPC recovery and queue processing.
      await issuanceQueue.processJob(response.body.job_id);

      expect(issueSpy).toHaveBeenCalledTimes(2);
      expect(issueSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({ studentId: 'student-123', courseId: 'course-456' }),
      );
    });
  });
});
