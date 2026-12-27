import http from 'http';
import { createApp } from './app';
import { disconnectDatabase } from './config/database';
import { env } from './config/env';
import { logger } from './config/logger';
import { createRedisClient, disconnectRedis } from './config/redis';
import { notificationsService } from './modules/notifications/notifications.service';
import { attachTrackingSocketServer } from './modules/tracking/tracking.socket';
import { StartedWorkers, startWorkers } from './queues/dispatch.worker';
import { closeQueues } from './queues/queues';

async function bootstrap() {
  const app = createApp();
  const httpServer = http.createServer(app);

  const pubClient = createRedisClient('api-pub');
  notificationsService.setPublisher(pubClient);

  const socketServer = attachTrackingSocketServer(httpServer, {
    enableRedisPubSub: true,
  });

  let workers: StartedWorkers | null = null;
  if (env.RUN_WORKERS_IN_API) {
    workers = await startWorkers();
  }

  httpServer.listen(env.PORT, () => {
    logger.info(
      { port: env.PORT, runWorkersInApi: env.RUN_WORKERS_IN_API, evalActors: env.ENABLE_EVAL_ACTORS },
      'Tomato Live API server listening'
    );
  });

  const shutdown = async (signal: string) => {
    logger.info({ signal }, 'Shutting down Tomato Live API server');
    await socketServer.close();
    if (workers) {
      await workers.close();
    }
    await closeQueues();
    await pubClient.quit();
    await disconnectRedis();
    await disconnectDatabase();
    httpServer.close(() => {
      process.exit(0);
    });
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((err) => {
  logger.error({ err: (err as Error).message }, 'Failed to start Tomato Live API server');
  process.exit(1);
});
