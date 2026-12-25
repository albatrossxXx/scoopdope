import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { Observable, tap } from 'rxjs';

export interface RequestLogContext {
  correlationId: string;
  userId?: string;
  method: string;
  url: string;
}

export const requestLogStorage = new AsyncLocalStorage<RequestLogContext>();

@Injectable()
export class RequestLoggingInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const request = http.getRequest();
    const response = http.getResponse();

    const incoming = request?.headers?.['x-correlation-id'];
    const correlationId =
      (Array.isArray(incoming) ? incoming[0] : incoming) || randomUUID();

    const userId =
      request?.user?.id ?? request?.user?.sub ?? request?.user?.userId;

    const logContext: RequestLogContext = {
      correlationId,
      userId,
      method: request?.method,
      url: request?.originalUrl ?? request?.url,
    };

    if (response?.setHeader) {
      response.setHeader('x-correlation-id', correlationId);
    }

    const startedAt = Date.now();

    return requestLogStorage.run(logContext, () =>
      next.handle().pipe(
        tap({
          next: () => {
            const durationMs = Date.now() - startedAt;
            this.log('info', 'REQUEST_COMPLETED', {
              ...logContext,
              durationMs,
            });
          },
          error: (err) => {
            const durationMs = Date.now() - startedAt;
            this.log('error', 'REQUEST_FAILED', {
              ...logContext,
              durationMs,
              error: err?.message ?? String(err),
            });
          },
        }),
      ),
    );
  }

  private log(
    level: 'info' | 'warn' | 'error',
    message: string,
    payload: Record<string, unknown>,
  ): void {
    const entry = JSON.stringify({
      level,
      message,
      timestamp: new Date().toISOString(),
      ...payload,
    });

    if (level === 'error') {
      // eslint-disable-next-line no-console
      console.error(entry);
    } else if (level === 'warn') {
      // eslint-disable-next-line no-console
      console.warn(entry);
    } else {
      // eslint-disable-next-line no-console
      console.log(entry);
    }
  }
}
