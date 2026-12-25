import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Subscription } from './entities/subscription.entity';
import { SubscriptionTier } from './enums/subscription-tier.enum';
import { SubscriptionStatus } from './enums/subscription-status.enum';
import { RedisService } from '../redis/redis.service';

const SUBSCRIPTION_CACHE_TTL_SECONDS = 300;

@Injectable()
export class SubscriptionsService {
  private readonly logger = new Logger(SubscriptionsService.name);

  constructor(
    @InjectRepository(Subscription)
    private readonly subscriptionRepository: Repository<Subscription>,
    private readonly redisService: RedisService,
  ) {}

  private getCacheKey(userId: string): string {
    return `subscription:active:${userId}`;
  }

  async getActiveSubscription(userId: string): Promise<Subscription | null> {
    const cacheKey = this.getCacheKey(userId);

    try {
      const cached = await this.redisService.get(cacheKey);
      if (cached) {
        return JSON.parse(cached) as Subscription;
      }
    } catch (error) {
      this.logger.warn(
        `Failed to read subscription cache for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const subscription = await this.subscriptionRepository.findOne({
      where: {
        userId,
        status: SubscriptionStatus.ACTIVE,
      },
      order: { createdAt: 'DESC' },
    });

    try {
      await this.redisService.set(
        cacheKey,
        JSON.stringify(subscription),
        SUBSCRIPTION_CACHE_TTL_SECONDS,
      );
    } catch (error) {
      this.logger.warn(
        `Failed to write subscription cache for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    return subscription;
  }

  async getUserTier(userId: string): Promise<SubscriptionTier> {
    const subscription = await this.getActiveSubscription(userId);
    return subscription?.tier ?? SubscriptionTier.FREE;
  }

  async invalidateSubscriptionCache(userId: string): Promise<void> {
    try {
      await this.redisService.del(this.getCacheKey(userId));
    } catch (error) {
      this.logger.warn(
        `Failed to invalidate subscription cache for user ${userId}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
}
