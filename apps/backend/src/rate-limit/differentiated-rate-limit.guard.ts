import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';

export const AUTH_RATE_LIMIT_KEY = 'auth_rate_limit';

/**
 * Marks a route (or controller) as an auth-specific endpoint.
 * Auth endpoints use a tighter limit (10 req/min) and do not
 * distinguish between authenticated and unauthenticated callers.
 */
export const AuthRateLimit = () => SetMetadata(AUTH_RATE_LIMIT_KEY, true);

export interface RateLimitTier {
  /** Maximum number of requests allowed within the window. */
  limit: number;
  /** Window length in milliseconds. */
  windowMs: number;
  /** Redis key prefix / store name for this tier. */
  store: string;
}

export const UNAUTHENTICATED_TIER: RateLimitTier = {
  limit: 20,
  windowMs: 60_000,
  store: 'ip_rate_limit',
};

export const AUTHENTICATED_TIER: RateLimitTier = {
  limit: 300,
  windowMs: 60_000,
  store: 'user_rate_limit',
};

export const AUTH_ENDPOINT_TIER: RateLimitTier = {
  limit: 10,
  windowMs: 60_000,
  store: 'auth_rate_limit',
};

/**
 * Minimal Redis client surface required by the sliding-window limiter.
 * Compatible with ioredis / node-redis style clients.
 */
export interface RateLimitRedisClient {
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zcard(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  pttl?(key: string): Promise<number>;
  eval?(script: string, numKeys: number, ...args: (string | number)[]): Promise<unknown>;
}

interface AuthenticatedRequest extends Request {
  user?: { id?: string; userId?: string; sub?: string };
}

/**
 * Sliding-window rate limiter that differentiates between authenticated
 * and unauthenticated callers.
 *
 * - Authenticated: 300 req/min per user (keyed by userId, `user_rate_limit` store)
 * - Unauthenticated: 20 req/min per IP (keyed by IP, `ip_rate_limit` store)
 * - Auth endpoints (`@AuthRateLimit()`): 10 req/min, no auth distinction
 *
 * On limit exceeded, sets the `Retry-After` header and throws 429.
 */
@Injectable()
export class DifferentiatedRateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly redis: RateLimitRedisClient,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const req = http.getRequest<AuthenticatedRequest>();
    const res = http.getResponse<Response>();

    const isAuthEndpoint = this.reflector.getAllAndOverride<boolean>(AUTH_RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    const tier = this.resolveTier(req, isAuthEndpoint);
    const identifier = this.resolveIdentifier(req, tier, isAuthEndpoint);
    const key = `${tier.store}:${identifier}`;

    const { allowed, retryAfterSeconds } = await this.consume(key, tier);

    if (!allowed) {
      res.setHeader('Retry-After', String(retryAfterSeconds));
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too Many Requests',
          error: 'Too Many Requests',
          retryAfter: retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    return true;
  }

  private resolveTier(req: AuthenticatedRequest, isAuthEndpoint: boolean): RateLimitTier {
    if (isAuthEndpoint) {
      return AUTH_ENDPOINT_TIER;
    }
    return this.getUserId(req) ? AUTHENTICATED_TIER : UNAUTHENTICATED_TIER;
  }

  private resolveIdentifier(
    req: AuthenticatedRequest,
    tier: RateLimitTier,
    isAuthEndpoint: boolean,
  ): string {
    if (!isAuthEndpoint) {
      const userId = this.getUserId(req);
      if (userId) {
        return userId;
      }
    }
    return this.getClientIp(req);
  }

  private getUserId(req: AuthenticatedRequest): string | undefined {
    const user = req.user;
    if (!user) {
      return undefined;
    }
    return user.id ?? user.userId ?? user.sub;
  }

  private getClientIp(req: AuthenticatedRequest): string {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0].trim();
    }
    if (Array.isArray(forwarded) && forwarded.length > 0) {
      return forwarded[0].split(',')[0].trim();
    }
    return req.ip ?? req.socket?.remoteAddress ?? 'unknown';
  }

  /**
   * Sliding-window consumption using a Redis sorted set.
   * Members are unique per request so concurrent requests are counted accurately.
   */
  private async consume(
    key: string,
    tier: RateLimitTier,
  ): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    const now = Date.now();
    const windowStart = now - tier.windowMs;
    const member = `${now}:${Math.random().toString(36).slice(2)}`;

    await this.redis.zremrangebyscore(key, 0, windowStart);
    await this.redis.zadd(key, now, member);
    const count = await this.redis.zcard(key);
    await this.redis.expire(key, Math.ceil(tier.windowMs / 1000));

    if (count <= tier.limit) {
      return { allowed: true, retryAfterSeconds: 0 };
    }

    // Remove the request we just added so rejected requests don't consume budget.
    await this.redis.zremrangebyscore(key, now, now);

    const retryAfterSeconds = Math.max(1, Math.ceil(tier.windowMs / 1000));
    return { allowed: false, retryAfterSeconds };
  }
}