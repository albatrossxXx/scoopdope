import { Injectable, Logger } from '@nestjs/common';
import { trace, Span, SpanStatusCode, Tracer, context, SpanKind } from '@opentelemetry/api';

export interface StellarRpcSpanAttributes {
  contractId?: string;
  network?: 'testnet' | 'mainnet';
  transactionHash?: string;
}

/**
 * Wrapper that creates a child span under the active trace context for each
 * Stellar/Soroban RPC call, tags it with the required attributes, and marks
 * failures with SpanStatusCode.ERROR using a redacted error message.
 */
export class StellarTracer {
  private readonly tracer: Tracer;
  private readonly logger = new Logger(StellarTracer.name);

  constructor(tracerName = 'stellar-service') {
    this.tracer = trace.getTracer(tracerName);
  }

  async traceRpc<T>(
    method: string,
    attributes: StellarRpcSpanAttributes,
    fn: () => Promise<T>,
    extractTransactionHash?: (result: T) => string | undefined,
  ): Promise<T> {
    const span: Span = this.tracer.startSpan(
      `stellar.rpc.${method}`,
      {
        kind: SpanKind.CLIENT,
        attributes: {
          'stellar.rpc.method': method,
          'stellar.contract_id': attributes.contractId ?? '',
          'stellar.network': attributes.network ?? 'testnet',
          ...(attributes.transactionHash
            ? { 'stellar.transaction_hash': attributes.transactionHash }
            : {}),
        },
      },
      context.active(),
    );

    return context.with(trace.setSpan(context.active(), span), async () => {
      try {
        const result = await fn();
        const txHash = extractTransactionHash?.(result) ?? attributes.transactionHash;
        if (txHash) {
          span.setAttribute('stellar.transaction_hash', txHash);
        }
        span.setStatus({ code: SpanStatusCode.OK });
        return result;
      } catch (error) {
        const message = this.redactErrorMessage(error);
        span.setStatus({ code: SpanStatusCode.ERROR, message });
        span.recordException(error instanceof Error ? error : new Error(message));
        throw error;
      } finally {
        span.end();
      }
    });
  }

  private redactErrorMessage(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error);
    // Redact potential secrets/keys and long payloads from error messages.
    return raw
      .replace(/(secret|private[_-]?key|seed|token|authorization)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
      .slice(0, 500);
  }
}

@Injectable()
export class StellarService {
  private readonly logger = new Logger(StellarService.name);
  private readonly stellarTracer = new StellarTracer();

  constructor(
    private readonly rpcUrl: string = process.env.STELLAR_RPC_URL ?? 'https://soroban-testnet.stellar.org',
    private readonly network: 'testnet' | 'mainnet' =
      (process.env.STELLAR_NETWORK as 'testnet' | 'mainnet') ?? 'testnet',
  ) {}

  async simulateTransaction(
    contractId: string,
    transactionXdr: string,
  ): Promise<any> {
    return this.stellarTracer.traceRpc(
      'simulateTransaction',
      { contractId, network: this.network },
      () => this.callRpc('simulateTransaction', { transaction: transactionXdr }),
    );
  }

  async sendTransaction(
    contractId: string,
    transactionXdr: string,
  ): Promise<any> {
    return this.stellarTracer.traceRpc(
      'sendTransaction',
      { contractId, network: this.network },
      () => this.callRpc('sendTransaction', { transaction: transactionXdr }),
      (result: any) => result?.hash ?? result?.id,
    );
  }

  async getTransaction(
    contractId: string,
    transactionHash: string,
  ): Promise<any> {
    return this.stellarTracer.traceRpc(
      'getTransaction',
      { contractId, network: this.network, transactionHash },
      () => this.callRpc('getTransaction', { hash: transactionHash }),
    );
  }

  private async callRpc(method: string, params: Record<string, unknown>): Promise<any> {
    const response = await fetch(this.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method,
        params,
      }),
    });

    if (!response.ok) {
      throw new Error(`Stellar RPC ${method} failed with status ${response.status}`);
    }

    const payload = await response.json();
    if (payload?.error) {
      throw new Error(
        `Stellar RPC ${method} error: ${payload.error.message ?? JSON.stringify(payload.error)}`,
      );
    }

    return payload?.result;
  }
}
