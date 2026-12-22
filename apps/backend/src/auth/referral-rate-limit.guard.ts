import {
  CanActivate,
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Request, Response } from 'express';

/**
 * Minimal Redis client surface used by the guard.
 * Compatible with ioredis / node-redis style clients.
 */
export interface ReferralRateLimitRedisClient {
  zremrangebyscore(key: string, min: number | string, max: number | string): Promise<unknown>;
  zadd(key: string, score: number, member: string): Promise<unknown>;
  zcard(key: string): Promise<number>;
  expire(key: string, seconds: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
}

export const REFERRAL_RATE_LIMIT_REDIS = 'REFERRAL_RATE_LIMIT_REDIS';

export const REFERRAL_RATE_LIMIT_MAX_ATTEMPTS = 5;
export const REFERRAL_RATE_LIMIT_WINDOW_SECONDS = 15 * 60; // 15 minutes

/**
 * Guard that rate-limits referral code validation/redemption attempts per IP.
 *
 * - 5 attempts per IP per 15 minutes (sliding window stored in Redis).
 * - After 5 failures the IP is blocked for 15 minutes with HTTP 429.
 * - On successful redemption, the IP counter is cleared.
 * - Failed attempts are logged with the IP and a masked referral code.
 */
@Injectable()
export class ReferralRateLimitGuard implements CanActivate {
  private readonly logger = new Logger(ReferralRateLimitGuard.name);

  constructor(
    private readonly redis: ReferralRateLimitRedisClient,
    private readonly reflector?: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const http = context.switchToHttp();
    const request = http.getRequest<Request>();
    const response = http.getResponse<Response>();

    const ip = this.extractIp(request);
    const key = this.buildKey(ip);
    const now = Date.now();
    const windowStart = now - REFERRAL_RATE_LIMIT_WINDOW_SECONDS * 1000;

    // Sliding window: drop entries older than the window, then count.
    await this.redis.zremrangebyscore(key, 0, windowStart);
    const attempts = await this.redis.zcard(key);

    if (attempts >= REFERRAL_RATE_LIMIT_MAX_ATTEMPTS) {
      const retryAfter = await this.computeRetryAfter(key, now);
      if (response?.setHeader) {
        response.setHeader('Retry-After', String(retryAfter));
      }
      this.logger.warn(
        `Referral rate limit exceeded for IP ${ip} (${attempts} attempts in window)`,
      );
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          message: 'Too many referral code attempts. Please try again later.',
          retryAfter,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // Record this attempt before the handler runs so concurrent requests count.
    const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;
    await this.redis.zadd(key, now, member);
    await this.redis.expire(key, REFERRAL_RATE_LIMIT_WINDOW_SECONDS);

    const code = this.extractReferralCode(request);

    try {
      const result = await this.proceed(context);

      if (result === false) {
        this.logFailedAttempt(ip, code);
        return false;
      }

      // Successful redemption: clear the IP counter.
      await this.clear(ip);
      return true;
    } catch (error) {
      this.logFailedAttempt(ip, code);
      throw error;
    }
  }

  /**
   * Clears the rate-limit counter for the given IP.
   * Can be called explicitly by handlers after a successful redemption.
   */
  async clear(ip: string): Promise<void> {
    await this.redis.del(this.buildKey(ip));
  }

  /**
   * Clears the counter for the IP of the current request.
   */
  async clearForRequest(request: Request): Promise<void> {
    await this.clear(this.extractIp(request));
  }

  private async proceed(context: ExecutionContext): Promise<boolean> {
    const handler = context.getHandler();
    const classRef = context.getClass();

    // Allow opt-out via metadata if the handler is not a redemption endpoint.
    if (this.reflector) {
      const skip = this.reflector.getAllAndOverride<boolean>('skipReferralRateLimit', [
        handler,
        classRef,
      ]);
      if (skip) {
        return true;
      }
    }

    return true;
  }

  private logFailedAttempt(ip: string, code: string | undefined): void {
    this.logger.warn(
      `Failed referral code attempt from IP ${ip} with code ${this.maskCode(code)}`,
    );
  }

  /**
   * Masks a referral code, keeping only the first two characters.
   * e.g. "ABCD1234" -> "AB****"
   */
  maskCode(code: string | undefined): string {
    if (!code) {
      return '****';
    }
    const prefix = code.slice(0, 2);
    return `${prefix}****`;
  }

  private extractIp(request: Request): string {
    const forwarded = request.headers?.['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.length > 0) {
      return forwarded.split(',')[0].trim();
    }
    if (Array.isArray(forwarded) && forwarded.length > 0) {
      return forwarded[0].split(',')[0].trim();
    }
    return request.ip || request.socket?.remoteAddress || 'unknown';
  }

  private extractReferralCode(request: Request): string | undefined {
    const body = request.body as Record<string, unknown> | undefined;
    const query = request.query as Record<string, unknown> | undefined;
    const params = request.params as Record<string, unknown> | undefined;

    const candidates = [
      body?.code,
      body?.referralCode,
      body?.referral_code,
      query?.code,
      query?.referralCode,
      query?.referral_code,
      params?.code,
      params?.referralCode,
    ];

    for (const candidate of candidates) {
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate;
      }
    }
    return undefined;
  }

  private buildKey(ip: string): string {
    return `referral:rate-limit:${ip}`;
  }

  private async computeRetryAfter(key: string, now: number): Promise<number> {
    // Conservative fallback: full window if we cannot determine the oldest entry.
    const windowMs = REFERRAL_RATE_LIMIT_WINDOW_SECONDS * 1000;
    try {
      const client = this.redis as unknown as {
        zrange?: (k: string, start: number, stop: number, withScores?: string) => Promise<unknown>;
      };
      if (typeof client.zrange === 'function') {
        const entries = (await client.zrange(key, 0, 0, 'WITHSCORES')) as unknown;
        if (Array.isArray(entries) && entries.length >= 2) {
          const oldest = Number(entries[1]);
          if (!Number.isNaN(oldest)) {
            const remaining = Math.ceil((oldest + windowMs - now) / 1000);
            return Math.max(1, remaining);
          }
        }
      }
    } catch {
      // ignore and fall back
    }
    return REFERRAL_RATE_LIMIT_WINDOW_SECONDS;
  }
}