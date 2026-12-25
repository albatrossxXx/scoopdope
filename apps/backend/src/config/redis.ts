import Redis from 'ioredis';
import { env } from './env';

let client: Redis | null = null;

/**
 * Lazily create a shared Redis client. Returns null when Redis is not
 * configured so callers can transparently fall back to the database.
 */
export function getRedis(): Redis | null {
  if (client) {
    return client;
  }

  const url = env.REDIS_URL;
  if (!url) {
    return null;
  }

  client = new Redis(url, {
    lazyConnect: false,
    maxRetriesPerRequest: 2,
  });

  client.on('error', (err) => {
    // Never let a cache failure crash the process.
    console.error('[redis] connection error', err);
  });

  return client;
}

/**
 * Read a JSON value from the cache. Returns null on miss or when Redis is
 * unavailable, so callers can fall back to the database.
 */
export async function cacheGet<T>(key: string): Promise<T | null> {
  const redis = getRedis();
  if (!redis) {
    return null;
  }

  try {
    const raw = await redis.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch (err) {
    console.error('[redis] get failed', key, err);
    return null;
  }
}

/**
 * Store a JSON value in the cache with a TTL (seconds).
 */
export async function cacheSet(
  key: string,
  value: unknown,
  ttlSeconds: number,
): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    return;
  }

  try {
    await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  } catch (err) {
    console.error('[redis] set failed', key, err);
  }
}

/**
 * Invalidate one or more cache keys. Used on writes so cached entities stay
 * consistent with the database.
 */
export async function cacheDel(...keys: string[]): Promise<void> {
  const redis = getRedis();
  if (!redis || keys.length === 0) {
    return;
  }

  try {
    await redis.del(...keys);
  } catch (err) {
    console.error('[redis] del failed', keys, err);
  }
}

/**
 * Remove every key matching a pattern (e.g. "courses:*"). Uses SCAN to avoid
 * blocking Redis with KEYS on large keyspaces.
 */
export async function cacheDelByPattern(pattern: string): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    return;
  }

  try {
    let cursor = '0';
    do {
      const [next, found] = await redis.scan(
        cursor,
        'MATCH',
        pattern,
        'COUNT',
        100,
      );
      cursor = next;
      if (found.length > 0) {
        await redis.del(...found);
      }
    } while (cursor !== '0');
  } catch (err) {
    console.error('[redis] pattern delete failed', pattern, err);
  }
}

/** Cache key builders for the frequently accessed entities. */
export const cacheKeys = {
  courseList: () => 'courses:list',
  course: (id: string | number) => `courses:${id}`,
  userProfile: (id: string | number) => `users:profile:${id}`,
  referralRateLimit: (ip: string) => `referral:ratelimit:${ip}`,
  userRateLimit: (userId: string | number) => `ratelimit:user:${userId}`,
  ipRateLimit: (ip: string) => `ratelimit:ip:${ip}`,
};

/** Result of a sliding-window rate-limit check. */
export interface SlidingWindowResult {
  /** Whether the caller has exceeded the configured limit. */
  exceeded: boolean;
  /** Number of requests recorded inside the current window. */
  count: number;
  /** Seconds the caller should wait before retrying (0 when not exceeded). */
  retryAfterSeconds: number;
}

/**
 * Check and record a request against a sliding-window rate limit stored in
 * Redis.
 *
 * Uses a sorted set keyed by `key`: expired entries are trimmed with
 * ZREMRANGEBYSCORE, the current request is appended with ZADD, the window
 * size is read with ZCARD and the key TTL is refreshed with EXPIRE.
 *
 * Fails open (never exceeded) when Redis is unavailable so an outage does not
 * block legitimate traffic.
 */
export async function checkSlidingWindowRateLimit(
  key: string,
  limit: number,
  windowSeconds: number,
): Promise<SlidingWindowResult> {
  const redis = getRedis();
  if (!redis) {
    return { exceeded: false, count: 0, retryAfterSeconds: 0 };
  }

  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const windowStart = now - windowMs;
  const member = `${now}:${Math.random().toString(36).slice(2, 10)}`;

  try {
    await redis.zremrangebyscore(key, 0, windowStart);
    await redis.zadd(key, now, member);
    const count = await redis.zcard(key);
    await redis.expire(key, windowSeconds);

    if (count <= limit) {
      return { exceeded: false, count, retryAfterSeconds: 0 };
    }

    // The request that must expire before the caller is back under the limit.
    const entries = await redis.zrange(key, 0, count - limit - 1, 'WITHSCORES');
    let oldestScore = now;
    for (let i = 1; i < entries.length; i += 2) {
      const score = Number(entries[i]);
      if (!Number.isNaN(score) && score < oldestScore) {
        oldestScore = score;
      }
    }

    const retryAfterMs = Math.max(0, oldestScore + windowMs - now);
    const retryAfterSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));

    return { exceeded: true, count, retryAfterSeconds };
  } catch (err) {
    console.error('[redis] sliding window rate limit failed', key, err);
    return { exceeded: false, count: 0, retryAfterSeconds: 0 };
  }
}

/** Check the per-user rate limit (authenticated callers). */
export async function checkUserRateLimit(
  userId: string | number,
  limit: number,
  windowSeconds: number,
): Promise<SlidingWindowResult> {
  return checkSlidingWindowRateLimit(
    cacheKeys.userRateLimit(userId),
    limit,
    windowSeconds,
  );
}

/** Check the per-IP rate limit (unauthenticated callers). */
export async function checkIpRateLimit(
  ip: string,
  limit: number,
  windowSeconds: number,
): Promise<SlidingWindowResult> {
  return checkSlidingWindowRateLimit(
    cacheKeys.ipRateLimit(ip),
    limit,
    windowSeconds,
  );
}

/** Sliding-window state for the referral rate limiter. */
export interface ReferralRateLimitState {
  /** Number of failed attempts recorded within the current window. */
  count: number;
  /** Epoch milliseconds of the oldest attempt still inside the window. */
  oldestAttemptAt: number | null;
  /** Epoch milliseconds at which the oldest attempt expires. */
  expiresAt: number | null;
}

/**
 * Read the current referral rate-limit state for an IP. Returns a zeroed
 * state on miss or when Redis is unavailable, so the limiter fails open
 * rather than blocking legitimate traffic.
 */
export async function getReferralRateLimit(
  ip: string,
): Promise<ReferralRateLimitState> {
  const empty: ReferralRateLimitState = {
    count: 0,
    oldestAttemptAt: null,
    expiresAt: null,
  };

  const redis = getRedis();
  if (!redis) {
    return empty;
  }

  try {
    const raw = await redis.get(cacheKeys.referralRateLimit(ip));
    if (!raw) {
      return empty;
    }
    const parsed = JSON.parse(raw) as Partial<ReferralRateLimitState>;
    return {
      count: typeof parsed.count === 'number' ? parsed.count : 0,
      oldestAttemptAt:
        typeof parsed.oldestAttemptAt === 'number'
          ? parsed.oldestAttemptAt
          : null,
      expiresAt: typeof parsed.expiresAt === 'number' ? parsed.expiresAt : null,
    };
  } catch (err) {
    console.error('[redis] referral rate limit get failed', ip, err);
    return empty;
  }
}

/**
 * Record a failed referral attempt for an IP using a sliding window.
 *
 * Attempts older than `windowSeconds` are dropped before the new attempt is
 * appended. The key TTL is refreshed so the window slides forward with each
 * failure. Returns the updated state (or null when Redis is unavailable).
 */
export async function recordReferralFailure(
  ip: string,
  windowSeconds: number,
): Promise<ReferralRateLimitState | null> {
  const redis = getRedis();
  if (!redis) {
    return null;
  }

  const now = Date.now();
  const windowMs = windowSeconds * 1000;
  const key = cacheKeys.referralRateLimit(ip);

  try {
    const current = await getReferralRateLimit(ip);
    const withinWindow =
      current.count > 0 &&
      current.oldestAttemptAt !== null &&
      now - current.oldestAttemptAt < windowMs;

    const next: ReferralRateLimitState = withinWindow
      ? {
          count: current.count + 1,
          oldestAttemptAt: current.oldestAttemptAt,
          expiresAt: (current.oldestAttemptAt as number) + windowMs,
        }
      : {
          count: 1,
          oldestAttemptAt: now,
          expiresAt: now + windowMs,
        };

    await redis.set(key, JSON.stringify(next), 'EX', windowSeconds);
    return next;
  } catch (err) {
    console.error('[redis] referral rate limit record failed', ip, err);
    return null;
  }
}

/**
 * Clear the referral rate-limit counter for an IP (e.g. after a successful
 * redemption). No-op when Redis is unavailable.
 */
export async function clearReferralRateLimit(ip: string): Promise<void> {
  const redis = getRedis();
  if (!redis) {
    return;
  }

  try {
    await redis.del(cacheKeys.referralRateLimit(ip));
  } catch (err) {
    console.error('[redis] referral rate limit clear failed', ip, err);
  }
}

/** Default TTLs (seconds) for cached entities. */
export const cacheTtl = {
  courseList: 300,
  course: 300,
  userProfile: 300,
};

/** Status values reported by a health sub-check. */
export type HealthCheckStatus = 'up' | 'down' | 'degraded' | 'skipped';

/** Result of a single dependency health sub-check. */
export interface HealthCheckResult {
  status: HealthCheckStatus;
  /** Whether this dependency is required for the service to be considered healthy. */
  critical: boolean;
  /** Round-trip latency of the check in milliseconds, when applicable. */
  latencyMs?: number;
  /** Human-readable detail, typically an error message when not up. */
  message?: string;
}

const DEFAULT_REDIS_PING_TIMEOUT_MS = 1000;

/**
 * Wrap a promise with a timeout so a hung dependency cannot block the health
 * endpoint indefinitely.
 */
function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

/**
 * Health indicator for Redis. Pings the shared client with a timeout.
 *
 * Redis is treated as a non-critical dependency: when it is unavailable the
 * overall service status becomes `degraded` rather than `down`, because the
 * application transparently falls back to the database.
 */
export async function checkRedisHealth(
  timeoutMs: number = DEFAULT_REDIS_PING_TIMEOUT_MS,
): Promise<HealthCheckResult> {
  const redis = getRedis();

  if (!redis) {
    return {
      status: 'skipped',
      critical: false,
      message: 'Redis is not configured',
    };
  }

  const startedAt = Date.now();

  try {
    const pong = await withTimeout(redis.ping(), timeoutMs, 'redis ping');
    const latencyMs = Date.now() - startedAt;

    if (pong !== 'PONG') {
      return {
        status: 'degraded',
        critical: false,
        latencyMs,
        message: `Unexpected ping response: ${String(pong)}`,
      };
    }

    return {
      status: 'up',
      critical: false,
      latencyMs,
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    const message = err instanceof Error ? err.message : String(err);

    return {
      status: 'down',
      critical: false,
      latencyMs,
      message,
    };
  }
}