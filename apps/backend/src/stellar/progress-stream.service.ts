import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Address, Horizon, Keypair, scValToNative, xdr } from '@stellar/stellar-sdk';
import { UsersService } from '../users/users.service';
import { redactErrorMessage } from '../common/utils/log-redactor';
import { symbolToCourseId } from './course-symbol.util';

const BASE_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 30000;
/** A stream that lived this long was healthy, so its drop is routine (Horizon closes idle streams). */
const HEALTHY_STREAM_MS = 10000;

export interface OnChainProgress {
  student: string;
  courseId: string;
  progressPct: number;
}

type StreamedTransaction = Pick<
  Horizon.ServerApi.TransactionRecord,
  'hash' | 'successful' | 'paging_token' | 'created_at' | 'envelope_xdr' | 'result_meta_xdr'
>;

/**
 * Pushes on-chain progress to `ProgressSyncGateway` (via `progress.updated`)
 * from a Horizon SSE stream instead of polling.
 *
 * Horizon has no per-contract transaction stream (contract `C...` addresses are
 * not accounts), so this follows the platform account, which submits the
 * backend's `record_progress` transactions.
 */
@Injectable()
export class ProgressStreamService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProgressStreamService.name);
  private readonly server: Horizon.Server;
  private readonly contractId: string;
  private account: string | null = null;
  private cursor: string | null = null;
  private closeStream: (() => void) | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private attempts = 0;
  private stopped = false;

  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly eventEmitter: EventEmitter2
  ) {
    this.server = new Horizon.Server(
      this.configService.get<string>('health.stellarHorizonUrl') ??
        'https://horizon-testnet.stellar.org'
    );
    this.contractId = this.configService.get<string>('stellar.analyticsContractId') ?? '';
  }

  onModuleInit() {
    const secretKey = this.configService.get<string>('stellar.secretKey');
    if (!this.contractId || !secretKey) {
      this.logger.warn('Analytics contract or Stellar key not configured — progress stream disabled');
      return;
    }
    try {
      this.account = Keypair.fromSecret(secretKey).publicKey();
    } catch {
      this.logger.error('Invalid STELLAR_SECRET_KEY — progress stream disabled');
      return;
    }
    void this.connect();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.closeStream?.();
    this.closeStream = null;
  }

  private async connect(): Promise<void> {
    try {
      // Start from a concrete cursor rather than "now", so transactions that
      // land while reconnecting are replayed instead of lost.
      this.cursor ??= await this.latestCursor();
      if (this.stopped) return;

      const openedAt = Date.now();
      let dropped = false;
      const close = this.server
        .transactions()
        .forAccount(this.account!)
        .cursor(this.cursor)
        .stream({
          onmessage: (record) => {
            const tx = record as unknown as StreamedTransaction;
            this.attempts = 0;
            this.cursor = tx.paging_token;
            this.handleTransaction(tx).catch((err) =>
              this.logger.error(`Failed to process tx ${tx.hash}: ${redactErrorMessage(err)}`)
            );
          },
          onerror: () => {
            if (dropped) return;
            dropped = true;
            this.closeStream?.();
            this.closeStream = null;
            if (Date.now() - openedAt >= HEALTHY_STREAM_MS) this.attempts = 0;
            this.scheduleReconnect();
          },
        });
      this.closeStream = close;
    } catch (err) {
      this.logger.warn(`Could not open progress stream: ${redactErrorMessage(err)}`);
      this.scheduleReconnect();
    }
  }

  private async latestCursor(): Promise<string> {
    const { records } = await this.server
      .transactions()
      .forAccount(this.account!)
      .order('desc')
      .limit(1)
      .call();
    return records[0]?.paging_token ?? '0';
  }

  private scheduleReconnect() {
    if (this.stopped) return;
    const delay = Math.min(BASE_RECONNECT_MS * 2 ** this.attempts, MAX_RECONNECT_MS);
    this.attempts++;
    this.logger.debug(`Progress stream closed — reconnecting in ${delay}ms`);
    this.reconnectTimer = setTimeout(() => void this.connect(), delay);
  }

  private async handleTransaction(tx: StreamedTransaction): Promise<void> {
    if (!tx.successful) return;

    for (const { student, courseId, progressPct } of this.decodeProgress(tx)) {
      const user = await this.usersService.findByStellarPublicKey(student);
      if (!user) continue;
      this.eventEmitter.emit('progress.updated', {
        userId: user.id,
        courseId,
        progressPct,
        updatedAt: tx.created_at,
      });
    }
  }

  /**
   * Prefers the emitted contract events. Horizon may omit `result_meta_xdr`, and
   * newer protocol metadata may be unknown to the SDK; the successful call's
   * arguments carry the same values, so fall back to those.
   */
  private decodeProgress(tx: StreamedTransaction): OnChainProgress[] {
    if (tx.result_meta_xdr) {
      try {
        return this.decodeEvents(tx.result_meta_xdr);
      } catch {
        this.logger.debug(`Unreadable metadata for tx ${tx.hash}; decoding its envelope`);
      }
    }
    return this.decodeInvocations(tx.envelope_xdr);
  }

  private decodeEvents(metaXdr: string): OnChainProgress[] {
    const meta = xdr.TransactionMeta.fromXDR(metaXdr, 'base64');
    const events = meta.v3().sorobanMeta()?.events() ?? [];

    return events.flatMap((event) => {
      const id = event.contractId();
      if (!id || Address.contract(id as Buffer).toString() !== this.contractId) return [];
      const body = event.body().v0();
      const [contract, name] = body.topics().map((topic) => scValToNative(topic));
      if (contract !== 'analytics' || name !== 'prog_upd') return [];
      const [student, course, pct] = scValToNative(body.data());
      return [this.toProgress(student, course, pct)];
    });
  }

  private decodeInvocations(envelopeXdr: string): OnChainProgress[] {
    const envelope = xdr.TransactionEnvelope.fromXDR(envelopeXdr, 'base64');
    const type = envelope.switch().name;
    if (type !== 'envelopeTypeTx' && type !== 'envelopeTypeTxFeeBump') return [];
    const inner =
      type === 'envelopeTypeTxFeeBump' ? envelope.feeBump().tx().innerTx().v1() : envelope.v1();

    return inner
      .tx()
      .operations()
      .flatMap((operation) => {
        const body = operation.body();
        if (body.switch().name !== 'invokeHostFunction') return [];
        const fn = body.invokeHostFunctionOp().hostFunction();
        if (fn.switch().name !== 'hostFunctionTypeInvokeContract') return [];
        const call = fn.invokeContract();
        if (
          Address.fromScAddress(call.contractAddress()).toString() !== this.contractId ||
          call.functionName().toString() !== 'record_progress'
        ) {
          return [];
        }
        // record_progress(caller, student, course_id, progress_pct)
        const [, student, course, pct] = call.args().map((arg) => scValToNative(arg));
        return [this.toProgress(student, course, pct)];
      });
  }

  private toProgress(student: unknown, course: unknown, pct: unknown): OnChainProgress {
    return {
      student: String(student),
      courseId: symbolToCourseId(String(course)),
      progressPct: Number(pct),
    };
  }
}
