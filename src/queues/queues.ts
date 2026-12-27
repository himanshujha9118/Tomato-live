import { Queue } from 'bullmq';
import { getBullMQConnection } from '../config/redis';
import { env } from '../config/env';

export const QUEUE_NAMES = {
  DISPATCH: 'order-dispatch',
  OFFER_EXPIRY: 'offer-expiry',
  RIDER_CLEANUP: 'rider-cleanup',
} as const;

export interface DispatchJobData {
  orderId: string;
  attempt: number;
  excludedRiderIds: string[];
  triggeredAt: string;
}

export interface OfferExpiryJobData {
  offerId: string;
  orderId: string;
  riderId: string;
  attempt: number;
  excludedRiderIds: string[];
}

let dispatchQueue: Queue<DispatchJobData> | null = null;
let offerExpiryQueue: Queue<OfferExpiryJobData> | null = null;
let riderCleanupQueue: Queue | null = null;

export function getDispatchQueue(): Queue<DispatchJobData> {
  if (!dispatchQueue) {
    dispatchQueue = new Queue<DispatchJobData>(QUEUE_NAMES.DISPATCH, {
      connection: getBullMQConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'exponential', delay: 1000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return dispatchQueue;
}

export function getOfferExpiryQueue(): Queue<OfferExpiryJobData> {
  if (!offerExpiryQueue) {
    offerExpiryQueue = new Queue<OfferExpiryJobData>(QUEUE_NAMES.OFFER_EXPIRY, {
      connection: getBullMQConnection(),
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: 'fixed', delay: 1000 },
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    });
  }
  return offerExpiryQueue;
}

export function getRiderCleanupQueue(): Queue {
  if (!riderCleanupQueue) {
    riderCleanupQueue = new Queue(QUEUE_NAMES.RIDER_CLEANUP, {
      connection: getBullMQConnection(),
      defaultJobOptions: {
        removeOnComplete: 50,
        removeOnFail: 50,
      },
    });
  }
  return riderCleanupQueue;
}

export async function enqueueOrderDispatch(
  orderId: string,
  attempt = 1,
  excludedRiderIds: string[] = [],
  delayMs = 0
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    'dispatch-order',
    {
      orderId,
      attempt,
      excludedRiderIds,
      triggeredAt: new Date().toISOString(),
    },
    {
      jobId: `dispatch-${orderId}-attempt-${attempt}`,
      ...(delayMs > 0 ? { delay: delayMs } : {}),
    }
  );
}

export async function enqueueOfferExpiry(data: OfferExpiryJobData): Promise<void> {
  const queue = getOfferExpiryQueue();
  await queue.add('expire-offer', data, {
    delay: env.OFFER_TIMEOUT_SECONDS * 1000,
    jobId: `expire-offer-${data.offerId}`,
  });
}

export async function closeQueues(): Promise<void> {
  await Promise.all([
    dispatchQueue?.close(),
    offerExpiryQueue?.close(),
    riderCleanupQueue?.close(),
  ]);
  dispatchQueue = null;
  offerExpiryQueue = null;
  riderCleanupQueue = null;
}
