import { disconnectDatabase } from './config/database';
import { logger } from './config/logger';
import { createRedisClient, disconnectRedis } from './config/redis';
import { notificationsService } from './modules/notifications/notifications.service';
import { startWorkers } from './queues/dispatch.worker';
import { closeQueues } from './queues/queues';

async function bootstrapWorker() {
  const pubClient = createRedisClient('worker-pub');
  notificationsService.setPublisher(pubClient);

  const workers = await startWorkers();
  logger.info('Tomato Live standalone worker process running');

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down Tomato Live worker process');
    await workers.close();
    await closeQueues();
    await pubClient.quit();
    await disconnectRedis();
    await disconnectDatabase();
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrapWorker().catch((err) => {
  logger.error({ err: (err as Error).message }, 'Failed to start Tomato Live worker process');
  process.exit(1);
});
