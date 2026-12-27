import crypto from 'crypto';
import { EventEmitter } from 'events';
import { logger } from '../../config/logger';

export interface OrderTrackingEvent {
  type: 'order:status' | 'rider:location' | 'order:eta' | 'order:delivered' | 'rider:offer';
  orderId?: string;
  riderId?: string;
  sourceId?: string;
  payload: Record<string, unknown>;
}

export const REALTIME_CHANNEL = 'tomato:realtime';
export const PROCESS_SOURCE_ID = crypto.randomUUID();

class NotificationsService extends EventEmitter {
  private publisher: { publish: (channel: string, message: string) => Promise<number> } | null = null;

  setPublisher(pub: { publish: (channel: string, message: string) => Promise<number> } | null) {
    this.publisher = pub;
  }

  async publish(event: OrderTrackingEvent): Promise<void> {
    const tagged: OrderTrackingEvent = {
      ...event,
      sourceId: event.sourceId ?? PROCESS_SOURCE_ID,
    };

    this.emit('realtime', tagged);

    if (this.publisher) {
      try {
        await this.publisher.publish(REALTIME_CHANNEL, JSON.stringify(tagged));
      } catch (err) {
        logger.warn({ err: (err as Error).message }, 'Failed to publish realtime event to Redis');
      }
    }
  }

  async notifyRiderOffer(riderId: string, offerId: string, orderId: string, expiresAt: Date): Promise<void> {
    await this.publish({
      type: 'rider:offer',
      riderId,
      orderId,
      payload: {
        offer_id: offerId,
        order_id: orderId,
        expiresAt: expiresAt.toISOString(),
      },
    });
  }

  async notifyOrderStatus(orderId: string, status: string, extra: Record<string, unknown> = {}): Promise<void> {
    await this.publish({
      type: status === 'DELIVERED' ? 'order:delivered' : 'order:status',
      orderId,
      payload: {
        orderId,
        status,
        timestamp: new Date().toISOString(),
        ...extra,
      },
    });
  }
}

export const notificationsService = new NotificationsService();
