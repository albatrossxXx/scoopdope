import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  SetMetadata,
  UseGuards,
  applyDecorators,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { SubscriptionTier } from '../enums/subscription-tier.enum';
import { SubscriptionsService } from '../subscriptions.service';

export const REQUIRES_SUBSCRIPTION_KEY = 'requires_subscription_tier';

const SUBSCRIPTION_CACHE_TTL_SECONDS = 300;

const TIER_RANK: Record<SubscriptionTier, number> = {
  [SubscriptionTier.FREE]: 0,
  [SubscriptionTier.PRO]: 1,
  [SubscriptionTier.ENTERPRISE]: 2,
};

@Injectable()
export class SubscriptionGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(SubscriptionsService)
    private readonly subscriptionsService: SubscriptionsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const requiredTier = this.reflector.getAllAndOverride<SubscriptionTier>(
      REQUIRES_SUBSCRIPTION_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (!requiredTier || requiredTier === SubscriptionTier.FREE) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const userId: string | undefined = request?.user?.id ?? request?.user?.userId;

    if (!userId) {
      throw new ForbiddenException({
        message: 'An active subscription is required to access this resource.',
        upgradeUrl: '/pricing',
      });
    }

    const activeTier = await this.getActiveTier(userId);

    if (TIER_RANK[activeTier] < TIER_RANK[requiredTier]) {
      throw new ForbiddenException({
        message: `This feature requires a ${requiredTier} subscription.`,
        upgradeUrl: '/pricing',
      });
    }

    return true;
  }

  private async getActiveTier(userId: string): Promise<SubscriptionTier> {
    const cacheKey = `subscription:tier:${userId}`;
    const redis = (this.subscriptionsService as any).redis;

    if (redis?.get) {
      const cached = await redis.get(cacheKey);
      if (cached) {
        return cached as SubscriptionTier;
      }
    }

    const subscription = await this.subscriptionsService.findActiveByUserId(userId);
    const tier = subscription?.tier ?? SubscriptionTier.FREE;

    if (redis?.set) {
      await redis.set(cacheKey, tier, 'EX', SUBSCRIPTION_CACHE_TTL_SECONDS);
    }

    return tier;
  }
}

export function RequiresSubscription(tier: SubscriptionTier) {
  return applyDecorators(
    SetMetadata(REQUIRES_SUBSCRIPTION_KEY, tier),
    UseGuards(SubscriptionGuard),
  );
}
