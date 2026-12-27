import { Worker } from 'bullmq';
import { logger } from '../config/logger';
import { getBullMQConnection } from '../config/redis';
import { dispatchService } from '../modules/dispatch/dispatch.service';
import { ridersRepository } from '../modules/riders/riders.repository';
import {
  DispatchJobData,
  OfferExpiryJobData,
  QUEUE_NAMES,
  getRiderCleanupQueue,
} from './queues';

export interface StartedWorkers {
  dispatchWorker: Worker<DispatchJobData>;
  offerExpiryWorker: Worker<OfferExpiryJobData>;
  riderCleanupWorker: Worker;
  close: () => Promise<void>;
}

export async function startWorkers(): Promise<StartedWorkers> {
  const connection = getBullMQConnection();

  const dispatchWorker = new Worker<DispatchJobData>(
    QUEUE_NAMES.DISPATCH,
    async (job) => {
      return dispatchService.processDispatchJob(job.data);
    },
    {
      connection,
      concurrency: 10,
    }
  );

  const offerExpiryWorker = new Worker<OfferExpiryJobData>(
    QUEUE_NAMES.OFFER_EXPIRY,
    async (job) => {
      return dispatchService.processOfferExpiryJob(job.data);
    },
    {
      connection,
      concurrency: 10,
    }
  );

  const riderCleanupWorker = new Worker(
    QUEUE_NAMES.RIDER_CLEANUP,
    async () => {
      const markedOffline = await ridersRepository.markStaleRidersOffline();
      if (markedOffline > 0) {
        logger.info({ markedOffline }, 'Marked inactive riders offline');
      }
      return { markedOffline };
    },
    {
      connection,
      concurrency: 1,
    }
  );

  dispatchWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'Dispatch job failed');
  });

  offerExpiryWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'Offer expiry job failed');
  });

  riderCleanupWorker.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, err: err.message }, 'Rider cleanup job failed');
  });

  // Schedule periodic stale-rider offline sweep every 15 seconds
  const cleanupQueue = getRiderCleanupQueue();
  await cleanupQueue.upsertJobScheduler(
    'sweep-offline-riders',
    { every: 15_000 },
    { name: 'sweep-offline-riders', data: {} }
  );

  logger.info('BullMQ dispatch, offer-expiry, and rider-cleanup workers started');

  return {
    dispatchWorker,
    offerExpiryWorker,
    riderCleanupWorker,
    close: async () => {
      await Promise.all([
        dispatchWorker.close(),
        offerExpiryWorker.close(),
        riderCleanupWorker.close(),
      ]);
    },
  };
}
