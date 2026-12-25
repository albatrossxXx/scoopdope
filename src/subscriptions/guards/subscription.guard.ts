import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  SetMetadata,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SubscriptionTier } from '../enums/subscription-tier.enum';
import { SubscriptionsService } from '../subscriptions.service';

const REQUIRES_SUBSCRIPTION_KEY = 'requires_subscription';
const SUBSCRIPTION_CACHE_TTL_SECONDS = 300;
const UPGRADE_URL = '/pricing';

/**
 * Marks a route (or controller) as requiring at least the given subscription tier.
 * Enforced at the API layer by {@link SubscriptionGuard}.
 */
export const RequiresSubscription = (tier: SubscriptionTier) =>
  SetMetadata(REQUIRES_SUBSCRIPTION_KEY, tier);

interface CachedSubscription {
  tier: SubscriptionTier;
  isActive: boolean;
}

@Injectable()
export class SubscriptionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly subscriptionsService: SubscriptionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredTier = this.reflector.getAllAndOverride<SubscriptionTier>(
      REQUIRES_SUBSCRIPTION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredTier) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const userId: string | undefined = request?.user?.id ?? request?.user?.userId;

    if (!userId) {
      throw new ForbiddenException({
        message: 'An active subscription is required to access this resource.',
        upgradeUrl: UPGRADE_URL,
      });
    }

    const subscription = await this.getActiveSubscription(userId);

    if (!subscription.isActive || !this.tierSatisfies(subscription.tier, requiredTier)) {
      throw new ForbiddenException({
        message: 'Your current plan does not include access to this feature. Please upgrade to continue.',
        upgradeUrl: UPGRADE_URL,
      });
    }

    return true;
  }

  private async getActiveSubscription(userId: string): Promise<CachedSubscription> {
    const cacheKey = `subscription:active:${userId}`;
    const cached = await this.readCache(cacheKey);

    if (cached) {
      return cached;
    }

    const active = await this.subscriptionsService.getActiveSubscription(userId);
    const result: CachedSubscription = {
      tier: active?.tier ?? SubscriptionTier.FREE,
      isActive: Boolean(active && active.isActive !== false),
    };

    await this.writeCache(cacheKey, result);
    return result;
  }

  private tierSatisfies(actual: SubscriptionTier, required: SubscriptionTier): boolean {
    const order: SubscriptionTier[] = [
      SubscriptionTier.FREE,
      SubscriptionTier.BASIC,
      SubscriptionTier.PRO,
      SubscriptionTier.ENTERPRISE,
    ];
    return order.indexOf(actual) >= order.indexOf(required);
  }

  private async readCache(key: string): Promise<CachedSubscription | null> {
    const redis = this.getRedisClient();
    if (!redis) {
      return null;
    }
    try {
      const raw = await redis.get(key);
      return raw ? (JSON.parse(raw) as CachedSubscription) : null;
    } catch {
      return null;
    }
  }

  private async writeCache(key: string, value: CachedSubscription): Promise<void> {
    const redis = this.getRedisClient();
    if (!redis) {
      return;
    }
    try {
      await redis.set(key, JSON.stringify(value), 'EX', SUBSCRIPTION_CACHE_TTL_SECONDS);
    } catch {
      // Cache failures must not block authorization checks.
    }
  }

  private getRedisClient(): {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, mode: string, ttl: number): Promise<unknown>;
  } | null {
    const service = this.subscriptionsService as unknown as {
      redis?: {
        get(key: string): Promise<string | null>;
        set(key: string, value: string, mode: string, ttl: number): Promise<unknown>;
      };
    };
    return service.redis ?? null;
  }
}
