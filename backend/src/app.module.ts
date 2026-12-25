import { Module, MiddlewareConsumer, NestModule, Global } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import { Request, Response, NextFunction } from 'express';

/**
 * Shared async context holding per-request correlation data.
 * Exported so services can read the correlation ID when logging.
 */
export const correlationContext = new AsyncLocalStorage<{
  correlationId: string;
  userId?: string;
  method?: string;
  url?: string;
}>();

/**
 * Middleware that reads or generates an `x-correlation-id` header,
 * stores it in AsyncLocalStorage, and echoes it back on the response.
 */
export class CorrelationIdMiddleware {
  use(req: Request, res: Response, next: NextFunction): void {
    const incoming = req.headers['x-correlation-id'];
    const correlationId =
      (Array.isArray(incoming) ? incoming[0] : incoming) || randomUUID();

    res.setHeader('x-correlation-id', correlationId);

    correlationContext.run(
      {
        correlationId,
        method: req.method,
        url: req.originalUrl || req.url,
      },
      () => next(),
    );
  }
}

/**
 * Structured JSON logger that enriches every log line with the
 * correlation ID and request context from AsyncLocalStorage.
 */
export class StructuredLoggerService {
  private write(level: string, message: string, meta?: Record<string, unknown>): void {
    const ctx = correlationContext.getStore();
    const payload = {
      timestamp: new Date().toISOString(),
      level,
      message,
      correlationId: ctx?.correlationId,
      userId: ctx?.userId,
      method: ctx?.method,
      url: ctx?.url,
      ...meta,
    };
    // eslint-disable-next-line no-console
    console.log(JSON.stringify(payload));
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.write('error', message, meta);
  }
}

/**
 * Interceptor that logs a REQUEST_COMPLETED entry with durationMs
 * when each HTTP request finishes.
 */
export class RequestLoggingInterceptor {
  private readonly logger = new StructuredLoggerService();

  intercept(context: any, next: any) {
    const start = Date.now();
    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();

    res.on('finish', () => {
      const durationMs = Date.now() - start;
      this.logger.info('REQUEST_COMPLETED', {
        durationMs,
        statusCode: res.statusCode,
        method: req.method,
        url: req.originalUrl || req.url,
      });
    });

    return next.handle();
  }
}

@Global()
@Module({
  providers: [
    StructuredLoggerService,
    {
      provide: APP_INTERCEPTOR,
      useClass: RequestLoggingInterceptor,
    },
  ],
  exports: [StructuredLoggerService],
})
export class AppModule implements NestModule {
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(CorrelationIdMiddleware).forRoutes('*');
  }
}
