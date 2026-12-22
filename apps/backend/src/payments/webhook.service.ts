import { Injectable, Logger } from '@nestjs/common';
import type Stripe from 'stripe';

export interface PaymentWebhookEvent {
  id: string;
  type: string;
  data: Record<string, any>;
}

@Injectable()
export class WebhookService {
  private readonly logger = new Logger(WebhookService.name);

  /**
   * Process a Stripe webhook event that has already been verified by
   * `stripe.webhooks.constructEvent` in the controller.
   */
  async process(event: Stripe.Event): Promise<{ received: boolean }> {
    this.logger.log(`Processing verified Stripe webhook event: ${event?.id} (${event?.type})`);
    await this.processEvent(event as unknown as PaymentWebhookEvent);

    return { received: true };
  }

  protected async processEvent(event: PaymentWebhookEvent): Promise<void> {
    // Existing payment event handling is delegated here.
    this.logger.debug(`Handled payment event ${event?.id}`);
  }
}
