import {
  Injectable,
  Inject,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Cache } from 'cache-manager';
import { WINSTON_MODULE_PROVIDER } from 'nest-winston';
import { Logger } from 'winston';
import { HealthCheckService, TypeOrmHealthIndicator, MemoryHealthIndicator } from '@nestjs/terminus';
import { StellarHealthIndicator } from './indicators/stellar.health';
import { Gauge } from 'prom-client';
import {
  HEALTH_CACHE_TTL_MS,
  MEMORY_HEAP_THRESHOLD_BYTES,
  MEMORY_RSS_THRESHOLD_BYTES,
  MIN_CONTRACT_TTL_LEDGERS,
} from './health.constants';
import { HealthSystemInfo, HealthEnvironmentInfo, ProbeResult, ProbeCheckResult } from './health.types';
import { MigrationRunnerService } from '../database/migrations/migration-runner.service';

export type DependencyStatus = 'ok' | 'degraded' | 'down';

export interface DependencyCheckResult {
  status: 'up' | 'down';
  latencyMs?: number;
  message?: string;
}

export interface ContractTtlStatus {
  contractId: string;
  remainingLedgers: number | null;
  belowThreshold: boolean;
  message?: string;
}

export interface DependencyHealthResult {
  status: DependencyStatus;
  checks: {
    db: DependencyCheckResult;
    redis: DependencyCheckResult;
    stellar: DependencyCheckResult;
    contractTtl?: DependencyCheckResult;
  };
  contractTtl?: ContractTtlStatus[];
  timestamp: string;
}

@Injectable()
export class HealthService implements OnModuleInit {
  private readonly startTime = new Date();
  private readonly appVersion: string;
  private readonly nodeEnv: string;
  private readonly environmentName: string;
  private readonly stellarCritical: boolean;
  private isShuttingDown = false;

  private readonly healthGauge: Gauge<string>;
  private readonly contractTtlGauge: Gauge<string>;

  constructor(
    private readonly health: HealthCheckService,
    private readonly db: TypeOrmHealthIndicator,
    private readonly memory: MemoryHealthIndicator,
    private readonly stellar: StellarHealthIndicator,
    @Inject(CACHE_MANAGER) private readonly cacheManager: Cache,
    @Inject(WINSTON_MODULE_PROVIDER) private readonly logger: Logger,
    private readonly configService: ConfigService,
    private readonly migrationRunner: MigrationRunnerService,
  ) {
    this.appVersion = process.env.npm_package_version || '1.0.0';
    this.nodeEnv = this.configService.get<string>('nodeEnv') || 'development';
    this.environmentName = process.env.ENVIRONMENT_NAME || this.nodeEnv;
    this.stellarCritical = this.configService.get<boolean>('health.stellarCritical') ?? true;

    this.healthGauge = new Gauge({
      name: 'health_check_status',
      help: 'Health check status per probe type (1=up, 0=down)',
      labelNames: ['probe'],
      registers: [],
    });

    this.contractTtlGauge = new Gauge({
      name: 'contract_storage_ttl_remaining_ledgers',
      help: 'Remaining TTL (in ledgers) for each configured contract instance storage',
      labelNames: ['contract'],
      registers: [],
    });
  }

  onModuleInit() {
    try {
      const { register } = require('prom-client');
      register.registerMetric(this.healthGauge);
      register.registerMetric(this.contractTtlGauge);
    } catch {
    }
  }

  get isHealthy(): boolean {
    return !this.isShuttingDown;
  }

  setShuttingDown(value: boolean) {
    this.isShuttingDown = value;
  }

  getSystemInfo(): HealthSystemInfo {
    return {
      version: this.appVersion,
      uptime: process.uptime(),
      environment: this.nodeEnv,
      nodeVersion: process.version,
      platform: process.platform,
      memoryUsage: process.memoryUsage(),
      cpuLoad: process.cpuUsage() ? [0] : [0],
      startTime: this.startTime.toISOString(),
      environmentName: this.environmentName,
    };
  }

  getEnvironmentInfo(): HealthEnvironmentInfo {
    return {
      active: this.environmentName,
      inactive: this.environmentName === 'blue' ? 'green' : 'blue',
      region: process.env.AWS_REGION || 'local',
      timestamp: new Date().toISOString(),
    };
  }

  async checkLiveness(): Promise<ProbeResult> {
    const status = this.isShuttingDown ? 'error' : 'ok';
    const checks: Record<string, ProbeCheckResult> = {
      process: {
        status: this.isShuttingDown ? 'down' : 'up',
        message: this.isShuttingDown ? 'Shutting down' : 'Process alive',
      },
    };
    return { status, timestamp: new Date().toISOString(), checks };
  }

  async checkReadiness(): Promise<ProbeResult> {
    if (this.isShuttingDown) {
      return {
        status: 'error',
        timestamp: new Date().toISOString(),
        checks: {
          process: { status: 'down', message: 'Shutting down' },
        },
      };
    }

    const dependencyResult = await this.checkDependencies();

    const result: ProbeResult = {
      status: dependencyResult.status === 'down' ? 'error' : 'ok',
      timestamp: dependencyResult.timestamp,
      checks: {
        database: {
          status: dependencyResult.checks.db.status,
          latencyMs: dependencyResult.checks.db.latencyMs,
          message: dependencyResult.checks.db.message,
        },
        redis: {
          status: dependencyResult.checks.redis.status,
          latencyMs: dependencyResult.checks.redis.latencyMs,
          message: dependencyResult.checks.redis.message,
        },
        stellar: {
          status: dependencyResult.checks.stellar.status,
          latencyMs: dependencyResult.checks.stellar.latencyMs,
          message: dependencyResult.checks.stellar.message,
        },
      },
    };

    this.healthGauge.set({ probe: 'readiness' }, result.status === 'ok' ? 1 : 0);

    await this.withCache('readiness-migrations', async () => {
      const migrationResult = await this.checkMigrations();
      result.checks['migrations'] = migrationResult;
      if (migrationResult.status !== 'up') {
        result.status = 'error';
      }
    });

    return result;
  }

  /**
   * Aggregated dependency health check used by GET /health.
   * - Redis down => degraded
   * - Database or Stellar down => down
   */
  async checkDependencies(): Promise<DependencyHealthResult> {
    const [db, redis, stellar, contractTtl] = await Promise.all([
      this.checkDatabase(),
      this.checkRedisDependency(),
      this.checkStellar(),
      this.checkContractTtl(),
    ]);

    let status: DependencyStatus = 'ok';
    if (db.status === 'down' || stellar.status === 'down') {
      status = 'down';
    } else if (redis.status === 'down' || contractTtl.check.status === 'down') {
      status = 'degraded';
    }

    this.healthGauge.set({ probe: 'dependencies' }, status === 'down' ? 0 : 1);

    return {
      status,
      checks: { db, redis, stellar, contractTtl: contractTtl.check },
      contractTtl: contractTtl.statuses,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Queries remaining TTL (in ledgers) for each configured contract's instance
   * storage and alerts when any contract is below MIN_CONTRACT_TTL_LEDGERS.
   */
  async checkContractTtl(): Promise<{
    check: DependencyCheckResult;
    statuses: ContractTtlStatus[];
  }> {
    const contractIds = this.getConfiguredContractIds();
    if (contractIds.length === 0) {
      return { check: { status: 'up' }, statuses: [] };
    }

    const start = Date.now();
    const statuses: ContractTtlStatus[] = [];
    let anyBelowThreshold = false;
    let anyError = false;

    for (const contractId of contractIds) {
      try {
        const remainingLedgers = await this.fetchContractTtl(contractId);
        const belowThreshold =
          remainingLedgers !== null && remainingLedgers < MIN_CONTRACT_TTL_LEDGERS;

        if (remainingLedgers !== null) {
          this.contractTtlGauge.set({ contract: contractId }, remainingLedgers);
        }

        if (belowThreshold) {
          anyBelowThreshold = true;
          this.logger.warn('Contract storage TTL below minimum threshold', {
            contractId,
            remainingLedgers,
            thresholdLedgers: MIN_CONTRACT_TTL_LEDGERS,
            environment: this.environmentName,
          });
        }

        statuses.push({
          contractId,
          remainingLedgers,
          belowThreshold,
          message: belowThreshold
            ? `TTL ${remainingLedgers} ledgers below minimum ${MIN_CONTRACT_TTL_LEDGERS}`
            : undefined,
        });
      } catch (error: any) {
        anyError = true;
        this.logger.error('Failed to query contract storage TTL', {
          contractId,
          error: error?.message,
        });
        statuses.push({
          contractId,
          remainingLedgers: null,
          belowThreshold: false,
          message: `TTL query failed: ${error?.message ?? 'unknown error'}`,
        });
      }
    }

    if (anyBelowThreshold) {
      this.logger.warn('One or more contracts require TTL extension', {
        thresholdLedgers: MIN_CONTRACT_TTL_LEDGERS,
        affectedContracts: statuses.filter((s) => s.belowThreshold).map((s) => s.contractId),
      });
    }

    const check: DependencyCheckResult = {
      status: anyBelowThreshold || anyError ? 'down' : 'up',
      latencyMs: Date.now() - start,
      message: anyBelowThreshold
        ? `Contract TTL below ${MIN_CONTRACT_TTL_LEDGERS} ledgers`
        : anyError
          ? 'Contract TTL query failed for one or more contracts'
          : undefined,
    };

    return { check, statuses };
  }

  private getConfiguredContractIds(): string[] {
    const raw = this.configService.get<string | string[]>('contracts.ids');
    if (Array.isArray(raw)) {
      return raw.filter((id) => typeof id === 'string' && id.length > 0);
    }
    if (typeof raw === 'string' && raw.length > 0) {
      return raw
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    }
    const envRaw = process.env.CONTRACT_IDS;
    if (envRaw) {
      return envRaw
        .split(',')
        .map((id) => id.trim())
        .filter((id) => id.length > 0);
    }
    return [];
  }

  private async fetchContractTtl(contractId: string): Promise<number | null> {
    const rpcUrl = this.configService.get<string>('stellar.rpcUrl') || process.env.STELLAR_RPC_URL;
    if (!rpcUrl) {
      return null;
    }

    const response = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'getLedgerEntries',
        params: [
          {
            keys: [
              {
                contractData: {
                  contract: contractId,
                  key: 'instance',
                  durability: 'persistent',
                },
              },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      throw new Error(`Stellar RPC responded with status ${response.status}`);
    }

    const payload: any = await response.json();
    if (payload?.error) {
      throw new Error(payload.error.message || 'Stellar RPC error');
    }

    const entries: any[] = payload?.result?.entries ?? [];
    if (entries.length === 0) {
      return null;
    }

    const liveUntilLedgerSeq = entries[0]?.liveUntilLedgerSeq;
    if (typeof liveUntilLedgerSeq !== 'number') {
      return null;
    }

    const latestLedger = payload?.result?.latestLedger;
    if (typeof latestLedger === 'number') {
      return liveUntilLedgerSeq - latestLedger;
    }

    return liveUntilLedgerSeq;
  }

  private async checkDatabase(): Promise<DependencyCheckResult> {
    const start = Date.now();
    try {
      await this.db.pingCheck('database', { timeout: 3000 });
      return { status: 'up', latencyMs: Date.now() - start };
    } catch {
      return {
        status: 'down',
        message: 'Database unreachable',
        latencyMs: Date.now() - start,
      };
    }
  }

  private async checkRedisDependency(): Promise<DependencyCheckResult> {
    const result = await this.checkRedis();
    return {
      status: result.status === 'up' ? 'up' : 'down',
      latencyMs: result.latencyMs,
      message: result.message,
    };
  }

  private async checkStellar(): Promise<DependencyCheckResult> {
    const start = Date.now();
    try {
      const stellarCheck = await this.stellar.check('stellar');
      const details = stellarCheck['stellar'];
      return {
        status: 'up',
        latencyMs: typeof details?.latencyMs === 'number' ? details.latencyMs : Date.now() - start,
      };
    } catch {
      return {
        status: 'down',
        message: 'Stellar RPC is unreachable',
        latencyMs: Date.now() - start,
      };
    }
  }

  async checkStartup(): Promise<ProbeResult> {
    const checks: Record<string, ProbeCheckResult> = {
      initialized: {
        status: 'up',
        message: `Started at ${this.startTime.toISOString()}`,
      },
      uptime: {
        status: 'up',
        message: `${Math.floor(process.uptime())}s`,
      },
    };
    return {
      status: 'ok',
      timestamp: new Date().toISOString(),
      checks,
    };
  }

  async checkFull(): Promise<ProbeResult> {
    const result: ProbeResult = {
      status: 'ok',
      timestamp: new Date().toISOString(),
      checks: {},
    };

    await this.withCache('full-db', async () => {
      try {
        await this.db.pingCheck('database', { timeout: 5000 });
        result.checks['database'] = { status: 'up' };
      } catch {
        result.checks['database'] = { status: 'down', message: 'Database unreachable' };
        result.status = 'error';
      }
    });

    await this.withCache('full-redis', async () => {
      const redisResult = await this.checkRedis();
      result.checks['redis'] = redisResult;
      if (redisResult.status !== 'up') {
        result.status = 'error';
      }
    });

    let stellarResult: ProbeCheckResult;
    try {
      const stellarCheck = await this.stellar.check('stellar');
      const details = stellarCheck['stellar'];
      stellarResult = {
        status: 'up',
        latencyMs: typeof details?.latencyMs === 'number' ? details.latencyMs : undefined,
      };
    } catch {
      stellarResult = { status: 'down', message: 'Stellar Horizon is unreachable' };
    }
    result.checks['stellar'] = stellarResult;
    if (stellarResult.status === 'down' && this.stellarCritical) {
      result.status = 'error';
    }

    await this.withCache('full-memory-heap', async () => {
      try {
        await this.memory.checkHeap('memory_heap', MEMORY_HEAP_THRESHOLD_BYTES);
        result.checks['memory_heap'] = { status: 'up' };
      } catch {
        result.checks['memory_heap'] = { status: 'degraded', message: 'Heap usage high' };
      }
    });

    await this.withCache('full-memory-rss', async () => {
      try {
        await this.memory.checkRSS('memory_rss', MEMORY_RSS_THRESHOLD_BYTES);
        result.checks['memory_rss'] = { status: 'up' };
      } catch {
        result.checks['memory_rss'] = { status: 'degraded', message: 'RSS usage high' };
      }
    });

    await this.withCache('full-migrations', async () => {
      const migrationResult = await this.checkMigrations();
      result.checks['migrations'] = migrationResult;
      if (migrationResult.status !== 'up') {
        result.status = 'error';
      }
    });

    await this.withCache('full-contract-ttl', async () => {
      const ttlResult = await this.checkContractTtl();
      result.checks['contract_ttl'] = {
        status: ttlResult.check.status === 'up' ? 'up' : 'degraded',
        latencyMs: ttlResult.check.latencyMs,
        message: ttlResult.check.message,
      };
    });

    this.healthGauge.set({ probe: 'full' }, result.status === 'ok' ? 1 : 0);
    this.healthGauge.set({ probe: 'readiness' }, result.status === 'ok' ? 1 : 0);

    return result;
  }

  async checkMigrations(): Promise<ProbeCheckResult> {
    try {
      const status = await this.migrationRunner.getStatus();
      const pending = status.pendingMigrations ?? [];

      if (pending.length > 0) {
        this.logger.warn('Pending database migrations detected', {
          pendingMigrations: pending,
          environment: this.environmentName,
        });
        return {
          status: 'down',
          message: `${pending.length} pending migration(s): ${pending.join(', ')}`,
        };
      }

      return { status: 'up' };
    } catch (error: any) {
      this.logger.error('Failed to determine migration status', {
        error: error?.message,
      });
      return {
        status: 'down',
        message: `Migration status unavailable: ${error?.message ?? 'unknown error'}`,
      };
    }
  }

  private async checkRedis(): Promise<ProbeCheckResult> {
    const key = 'health-check';
    const testValue = Date.now().toString();
    const start = Date.now();

    try {
      await this.cacheManager.set(key, testValue, 1000);
      const retrieved = await this.cacheManager.get(key);
      const latencyMs = Date.now() - start;

      if (retrieved === testValue) {
        return { status: 'up', latencyMs };
      }
      return { status: 'down', message: 'Redis value mismatch', latencyMs };
    } catch (error: any) {
      return { status: 'down', message: error.message, latencyMs: Date.now() - start };
    }
  }

  private async withCache<T>(cacheKey: string, fn: () => Promise<T>): Promise<T> {
    try {
      const cached = await this.cacheManager.get<T>(`health:${cacheKey}`);
      if (cached !== null && cached !== undefined) {
        return cached;
      }
    } catch {
    }

    const result = await fn();

    try {
      await this.cacheManager.set(`health:${cacheKey}`, result, HEALTH_CACHE_TTL_MS);
    } catch {
    }

    return result;
  }
}
