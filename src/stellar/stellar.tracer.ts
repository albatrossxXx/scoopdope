import { Span, SpanStatusCode, trace, Tracer } from '@opentelemetry/api';

export interface StellarSpanAttributes {
  contractId?: string;
  network?: 'testnet' | 'mainnet';
  transactionHash?: string;
}

export interface StellarTracerOptions {
  tracerName?: string;
  tracerVersion?: string;
}

const DEFAULT_TRACER_NAME = 'stellar-service';
const DEFAULT_TRACER_VERSION = '1.0.0';

/**
 * Redacts potentially sensitive values from an error message before it is
 * attached to a span. Strips long hex/base64-like tokens and URLs with
 * credentials so secrets never leak into the tracing backend.
 */
export function redactErrorMessage(message: string): string {
  if (!message) {
    return 'Unknown error';
  }
  return message
    .replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, '[REDACTED]')
    .replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/(secret|token|password|key)\s*[:=]\s*\S+/gi, '$1=[REDACTED]');
}

/**
 * Wraps outbound Stellar/Soroban RPC calls in an OpenTelemetry child span so
 * they can be correlated with the upstream API request trace.
 */
export class StellarTracer {
  private readonly tracer: Tracer;

  constructor(options: StellarTracerOptions = {}) {
    this.tracer = trace.getTracer(
      options.tracerName ?? DEFAULT_TRACER_NAME,
      options.tracerVersion ?? DEFAULT_TRACER_VERSION,
    );
  }

  /**
   * Executes `fn` inside a child span tagged with the Stellar RPC metadata.
   * The span is ended in a `finally` block and marked ERROR on failure.
   */
  async traceRpc<T>(
    method: string,
    attributes: StellarSpanAttributes,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    const span = this.tracer.startSpan(`stellar.rpc.${method}`, {
      attributes: {
        'stellar.rpc.method': method,
        'stellar.contract_id': attributes.contractId ?? '',
        'stellar.network': attributes.network ?? 'testnet',
        ...(attributes.transactionHash
          ? { 'stellar.transaction_hash': attributes.transactionHash }
          : {}),
      },
    });

    try {
      const result = await trace.withSpan(span, () => fn(span));
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      const message =
        error instanceof Error ? error.message : String(error ?? 'Unknown error');
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: redactErrorMessage(message),
      });
      if (error instanceof Error) {
        span.recordException(error);
      }
      throw error;
    } finally {
      span.end();
    }
  }
}

export const stellarTracer = new StellarTracer();
