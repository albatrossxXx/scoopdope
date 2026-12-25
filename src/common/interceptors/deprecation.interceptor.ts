import {
  CallHandler,
  ExecutionContext,
  GoneException,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';

export interface DeprecationEntry {
  sunsetDate: string;
  replacementRoute: string;
}

export type DeprecationRegistry = Record<string, DeprecationEntry>;

export const MIGRATION_GUIDE_URL = 'https://docs.scoopdope.app/api-versioning';

/**
 * Version-controlled registry of deprecated API routes.
 * Keys are normalized request paths (no query string, no trailing slash).
 * See docs/api-versioning.md for the 90-day sunset policy.
 */
export const DEPRECATION_REGISTRY: DeprecationRegistry = {
  '/api/v0/courses': {
    sunsetDate: '2025-03-01',
    replacementRoute: '/api/v2/courses',
  },
};

@Injectable()
export class DeprecationInterceptor implements NestInterceptor {
  constructor(
    private readonly registry: DeprecationRegistry = DEPRECATION_REGISTRY,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const request = context.switchToHttp().getRequest();
    const response = context.switchToHttp().getResponse();
    const path = this.normalizePath(request?.path ?? request?.url ?? '');
    const entry = this.registry[path];

    if (!entry) {
      return next.handle();
    }

    const sunsetTime = new Date(entry.sunsetDate).getTime();
    if (!Number.isNaN(sunsetTime) && sunsetTime < Date.now()) {
      throw new GoneException({
        error: 'endpoint_deprecated',
        message: `This endpoint was removed on ${entry.sunsetDate}. Use ${entry.replacementRoute} instead.`,
        migrationGuide: MIGRATION_GUIDE_URL,
        replacementEndpoint: entry.replacementRoute,
      });
    }

    response?.setHeader?.('Deprecation', 'true');
    response?.setHeader?.('Sunset', entry.sunsetDate);

    return next.handle();
  }

  private normalizePath(rawPath: string): string {
    const withoutQuery = rawPath.split('?')[0];
    return withoutQuery.length > 1 && withoutQuery.endsWith('/')
      ? withoutQuery.slice(0, -1)
      : withoutQuery;
  }
}
