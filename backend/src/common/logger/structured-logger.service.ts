import { Injectable, LoggerService } from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';

export interface LogContext {
  correlationId?: string;
  userId?: string;
  method?: string;
  url?: string;
  durationMs?: number;
  [key: string]: unknown;
}

/**
 * Async-local storage holding the per-request logging context.
 * Populated by CorrelationIdMiddleware and read by StructuredLoggerService
 * so that every log line emitted during a request shares the same
 * correlationId (and request metadata).
 */
export const logContextStorage = new AsyncLocalStorage<LogContext>();

export function getLogContext(): LogContext | undefined {
  return logContextStorage.getStore();
}

export function getCorrelationId(): string | undefined {
  return logContextStorage.getStore()?.correlationId;
}

export function generateCorrelationId(): string {
  return randomUUID();
}

type LogLevel = 'info' | 'warn' | 'error' | 'debug' | 'verbose';

@Injectable()
export class StructuredLoggerService implements LoggerService {
  private readonly isProduction = process.env.NODE_ENV === 'production';

  log(message: unknown, context?: string, meta?: Record<string, unknown>): void {
    this.write('info', message, context, meta);
  }

  warn(message: unknown, context?: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, context, meta);
  }

  error(message: unknown, context?: string, meta?: Record<string, unknown>): void {
    this.write('error', message, context, meta);
  }

  debug(message: unknown, context?: string, meta?: Record<string, unknown>): void {
    this.write('debug', message, context, meta);
  }

  verbose(message: unknown, context?: string, meta?: Record<string, unknown>): void {
    this.write('verbose', message, context, meta);
  }

  /**
   * Emit a structured REQUEST_COMPLETED log line with durationMs.
   */
  logRequestCompleted(meta: {
    method: string;
    url: string;
    statusCode?: number;
    durationMs: number;
    userId?: string;
  }): void {
    this.write('info', 'REQUEST_COMPLETED', 'HttpInterceptor', meta);
  }

  private write(
    level: LogLevel,
    message: unknown,
    context?: string,
    meta?: Record<string, unknown>,
  ): void {
    const store = logContextStorage.getStore();

    const payload: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      message: this.serializeMessage(message),
      correlationId: store?.correlationId ?? 'unknown',
      ...(store?.userId ? { userId: store.userId } : {}),
      ...(store?.method ? { method: store.method } : {}),
      ...(store?.url ? { url: store.url } : {}),
      ...(store?.durationMs !== undefined ? { durationMs: store.durationMs } : {}),
      ...(context ? { context } : {}),
      ...(meta ?? {}),
    };

    const line = JSON.stringify(payload);

    if (level === 'error') {
      // eslint-disable-next-line no-console
      console.error(line);
    } else if (level === 'warn') {
      // eslint-disable-next-line no-console
      console.warn(line);
    } else if (this.isProduction || level === 'info') {
      // eslint-disable-next-line no-console
      console.log(line);
    } else {
      // eslint-disable-next-line no-console
      console.log(line);
    }
  }

  private serializeMessage(message: unknown): unknown {
    if (message instanceof Error) {
      return {
        name: message.name,
        message: message.message,
        stack: message.stack,
      };
    }
    if (typeof message === 'string' || typeof message === 'number' || typeof message === 'boolean') {
      return message;
    }
    try {
      return JSON.parse(JSON.stringify(message));
    } catch {
      return String(message);
    }
  }
}
