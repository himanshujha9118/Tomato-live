import Redis from 'ioredis';
import { env } from './env';
import { logger } from './logger';

let sharedRedis: Redis | null = null;

export function createRedisClient(name = 'default'): Redis {
  const client = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: null, // Required for BullMQ compatibility
    enableReadyCheck: true,
    lazyConnect: false,
  });

  client.on('error', (err) => {
    logger.error({ err: err.message, client: name }, 'Redis connection error');
  });

  return client;
}

export function getRedis(): Redis {
  if (!sharedRedis) {
    sharedRedis = createRedisClient('api');
  }
  return sharedRedis;
}

export function getBullMQConnection(): { url: string; maxRetriesPerRequest: null } {
  return {
    url: env.REDIS_URL,
    maxRetriesPerRequest: null,
  };
}

export async function checkRedisHealth(): Promise<boolean> {
  try {
    const res = await getRedis().ping();
    return res === 'PONG';
  } catch {
    return false;
  }
}

export async function disconnectRedis(): Promise<void> {
  if (sharedRedis) {
    await sharedRedis.quit();
    sharedRedis = null;
  }
}
