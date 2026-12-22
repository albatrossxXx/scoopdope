import {
  Body,
  Controller,
  Get,
  Injectable,
  Logger,
  Module,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Param,
  Post,
  Sse,
} from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { InjectRepository, TypeOrmModule } from '@nestjs/typeorm';
import { Queue, Worker, Job as BullJob } from 'bullmq';
import { EventEmitter } from 'events';
import { Observable, fromEvent, map, takeWhile, merge, of } from 'rxjs';
import { Column, CreateDateColumn, Entity, PrimaryGeneratedColumn, Repository, UpdateDateColumn } from 'typeorm';

export type JobStatus = 'pending' | 'running' | 'completed' | 'failed';

export interface JobPayload {
  [key: string]: unknown;
}

export interface JobResult {
  [key: string]: unknown;
}

export interface JobErrorDetail {
  message: string;
  code?: string;
  stack?: string;
}

@Entity('jobs')
export class Job {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'varchar', length: 100 })
  type: string;

  @Column({ type: 'varchar', length: 20, default: 'pending' })
  status: JobStatus;

  @Column({ type: 'jsonb', nullable: true })
  payload: JobPayload | null;

  @Column({ type: 'jsonb', nullable: true })
  result: JobResult | null;

  @Column({ type: 'jsonb', nullable: true })
  error: JobErrorDetail | null;

  @CreateDateColumn({ name: 'created_at' })
  created_at: Date;

  @UpdateDateColumn({ name: 'updated_at' })
  updated_at: Date;
}

export const JOB_QUEUE_NAME = 'jobs';
export const JOB_EVENTS = {
  STATUS_CHANGED: 'job.status.changed',
} as const;

export interface JobStatusChangedEvent {
  jobId: string;
  status: JobStatus;
  job: Job;
}

export type JobHandler = (job: Job) => Promise<JobResult | void>;

@Injectable()
export class JobsService {
  private readonly logger = new Logger(JobsService.name);
  private readonly emitter = new EventEmitter();
  private readonly handlers = new Map<string, JobHandler>();

  constructor(
    @InjectRepository(Job)
    private readonly jobRepository: Repository<Job>,
  ) {
    this.emitter.setMaxListeners(0);
  }

  registerHandler(type: string, handler: JobHandler): void {
    this.handlers.set(type, handler);
  }

  getHandler(type: string): JobHandler | undefined {
    return this.handlers.get(type);
  }

  async createJob(type: string, payload: JobPayload = {}): Promise<Job> {
    const job = this.jobRepository.create({
      type,
      status: 'pending',
      payload,
      result: null,
      error: null,
    });
    const saved = await this.jobRepository.save(job);
    this.emitStatusChange(saved);
    return saved;
  }

  async findById(id: string): Promise<Job | null> {
    return this.jobRepository.findOne({ where: { id } });
  }

  async findByIdOrFail(id: string): Promise<Job> {
    const job = await this.findById(id);
    if (!job) {
      throw new NotFoundException(`Job ${id} not found`);
    }
    return job;
  }

  async updateStatus(
    id: string,
    status: JobStatus,
    options: { result?: JobResult | null; error?: JobErrorDetail | null } = {},
  ): Promise<Job> {
    const job = await this.findByIdOrFail(id);
    job.status = status;
    if (options.result !== undefined) {
      job.result = options.result;
    }
    if (options.error !== undefined) {
      job.error = options.error;
    }
    const saved = await this.jobRepository.save(job);
    this.emitStatusChange(saved);
    return saved;
  }

  async markRunning(id: string): Promise<Job> {
    return this.updateStatus(id, 'running');
  }

  async markCompleted(id: string, result: JobResult | null = null): Promise<Job> {
    return this.updateStatus(id, 'completed', { result });
  }

  async markFailed(id: string, error: JobErrorDetail): Promise<Job> {
    return this.updateStatus(id, 'failed', { error });
  }

  onStatusChange(listener: (event: JobStatusChangedEvent) => void): () => void {
    this.emitter.on(JOB_EVENTS.STATUS_CHANGED, listener);
    return () => this.emitter.off(JOB_EVENTS.STATUS_CHANGED, listener);
  }

  private emitStatusChange(job: Job): void {
    const event: JobStatusChangedEvent = {
      jobId: job.id,
      status: job.status,
      job,
    };
    this.emitter.emit(JOB_EVENTS.STATUS_CHANGED, event);
  }
}

@Injectable()
export class JobsQueueService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(JobsQueueService.name);
  private queue: Queue;
  private worker: Worker;

  constructor(
    private readonly configService: ConfigService,
    private readonly jobsService: JobsService,
  ) {}

  private getRedisConnection(): { host: string; port: number; password?: string; db?: number } {
    const redisUrl = this.configService.get<string>('REDIS_URL');
    if (redisUrl) {
      const parsed = new URL(redisUrl);
      return {
        host: parsed.hostname,
        port: parsed.port ? Number(parsed.port) : 6379,
        password: parsed.password || undefined,
        db: parsed.pathname && parsed.pathname.length > 1 ? Number(parsed.pathname.slice(1)) : undefined,
      };
    }
    return {
      host: this.configService.get<string>('REDIS_HOST', 'localhost'),
      port: Number(this.configService.get<string>('REDIS_PORT', '6379')),
      password: this.configService.get<string>('REDIS_PASSWORD') || undefined,
      db: this.configService.get<number>('REDIS_DB') ? Number(this.configService.get<number>('REDIS_DB')) : undefined,
    };
  }

  onModuleInit(): void {
    const connection = this.getRedisConnection();
    this.queue = new Queue(JOB_QUEUE_NAME, { connection });
    this.worker = new Worker(
      JOB_QUEUE_NAME,
      async (bullJob: BullJob) => this.processJob(bullJob),
      { connection },
    );
    this.worker.on('failed', (bullJob, err) => {
      this.logger.error(`BullMQ job ${bullJob?.id} failed: ${err?.message}`);
    });
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    await this.queue?.close();
  }

  async enqueue(type: string, payload: JobPayload = {}): Promise<Job> {
    const job = await this.jobsService.createJob(type, payload);
    await this.queue.add(type, { jobId: job.id, type, payload }, { jobId: job.id });
    return job;
  }

  private async processJob(bullJob: BullJob): Promise<void> {
    const { jobId, type } = bullJob.data as { jobId: string; type: string };
    try {
      await this.jobsService.markRunning(jobId);
      const handler = this.jobsService.getHandler(type);
      if (!handler) {
        throw new Error(`No handler registered for job type "${type}"`);
      }
      const job = await this.jobsService.findByIdOrFail(jobId);
      const result = await handler(job);
      await this.jobsService.markCompleted(jobId, (result as JobResult) ?? null);
    } catch (err) {
      const error = err as Error;
      await this.jobsService.markFailed(jobId, {
        message: error?.message ?? 'Unknown error',
        code: (error as { code?: string })?.code,
        stack: error?.stack,
      });
    }
  }
}

@Controller('api/v1/jobs')
export class JobsController {
  constructor(private readonly jobsService: JobsService) {}

  @Get(':id')
  async getJob(@Param('id') id: string): Promise<Job> {
    return this.jobsService.findByIdOrFail(id);
  }

  @Sse(':id/stream')
  async streamJob(@Param('id') id: string): Promise<Observable<{ data: Job }>> {
    const job = await this.jobsService.findByIdOrFail(id);

    const isTerminal = (status: JobStatus): boolean => status === 'completed' || status === 'failed';

    if (isTerminal(job.status)) {
      return of({ data: job });
    }

    const updates$ = fromEvent<JobStatusChangedEvent>(this.jobsService['emitter'], JOB_EVENTS.STATUS_CHANGED).pipe(
      map((event) => event),
    );

    return new Observable<{ data: Job }>((subscriber) => {
      subscriber.next({ data: job });

      const unsubscribe = this.jobsService.onStatusChange((event) => {
        if (event.jobId !== id) {
          return;
        }
        subscriber.next({ data: event.job });
        if (isTerminal(event.status)) {
          subscriber.complete();
        }
      });

      return () => unsubscribe();
    });
  }
}

@Module({
  imports: [
    ConfigModule,
    TypeOrmModule.forFeature([Job]),
  ],
  controllers: [JobsController],
  providers: [JobsService, JobsQueueService],
  exports: [JobsService, JobsQueueService],
})
export class JobsModule {}