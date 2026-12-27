import { OfferStatus, OrderStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { getRedis } from '../../config/redis';

export const REDIS_KEYS = {
  RIDER_GEO: 'riders:geo',
  RIDER_LAST_SEEN_ZSET: 'riders:last_seen_zset',
  riderLastSeen: (riderId: string) => `rider:last_seen:${riderId}`,
  riderMeta: (riderId: string) => `rider:meta:${riderId}`,
  riderDbSyncLock: (riderId: string) => `rider:db_sync:${riderId}`,
  riderHistorySampleLock: (riderId: string) => `rider:history_sample:${riderId}`,
} as const;

export interface NearbyRiderHit {
  riderId: string;
  distanceKm: number;
  latitude: number;
  longitude: number;
}

export class RidersRepository {
  async findRiderById(riderId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.rider.findUnique({
      where: { id: riderId },
      include: { user: { select: { id: true, name: true, email: true } } },
    });
  }

  async recordLocationInRedis(
    riderId: string,
    latitude: number,
    longitude: number,
    now = new Date()
  ): Promise<void> {
    const redis = getRedis();
    const nowMs = now.getTime();
    const offlineTtl = env.RIDER_OFFLINE_SECONDS;

    const pipeline = redis.pipeline();
    pipeline.geoadd(REDIS_KEYS.RIDER_GEO, longitude, latitude, riderId);
    pipeline.set(REDIS_KEYS.riderLastSeen(riderId), String(nowMs), 'EX', offlineTtl);
    pipeline.zadd(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, nowMs, riderId);
    pipeline.hset(REDIS_KEYS.riderMeta(riderId), {
      lat: String(latitude),
      lng: String(longitude),
      updatedAt: now.toISOString(),
    });
    pipeline.expire(REDIS_KEYS.riderMeta(riderId), Math.max(offlineTtl * 2, 120));
    await pipeline.exec();
  }

  async syncRiderLocationToPostgresIfNeeded(
    riderId: string,
    latitude: number,
    longitude: number,
    wasOffline: boolean,
    now = new Date()
  ): Promise<void> {
    const redis = getRedis();

    // Update PostgreSQL immediately when transitioning online, otherwise throttle DB writes
    let shouldUpdateRiderRow = wasOffline;
    if (!shouldUpdateRiderRow) {
      const acquired = await redis.set(
        REDIS_KEYS.riderDbSyncLock(riderId),
        '1',
        'EX',
        env.RIDER_LOCATION_PING_SECONDS,
        'NX'
      );
      shouldUpdateRiderRow = acquired === 'OK';
    }

    if (shouldUpdateRiderRow) {
      await prisma.rider.update({
        where: { id: riderId },
        data: {
          isOnline: true,
          lastSeenAt: now,
          currentLatitude: latitude,
          currentLongitude: longitude,
        },
      });
    }

    // Sample location history at a coarse interval (e.g. every 30s) rather than every 5s ping
    if (env.LOCATION_HISTORY_SAMPLE_SECONDS > 0) {
      const sampleAcquired = await redis.set(
        REDIS_KEYS.riderHistorySampleLock(riderId),
        '1',
        'EX',
        env.LOCATION_HISTORY_SAMPLE_SECONDS,
        'NX'
      );
      if (sampleAcquired === 'OK') {
        await prisma.riderLocation.create({
          data: {
            riderId,
            latitude,
            longitude,
            recordedAt: now,
          },
        });
      }
    }
  }

  async getRiderLatestCoordinates(
    riderId: string
  ): Promise<{ latitude: number; longitude: number; updatedAt: string } | null> {
    try {
      const redis = getRedis();
      const meta = await redis.hgetall(REDIS_KEYS.riderMeta(riderId));
      if (meta && meta.lat && meta.lng) {
        return {
          latitude: Number(meta.lat),
          longitude: Number(meta.lng),
          updatedAt: meta.updatedAt || new Date().toISOString(),
        };
      }
    } catch {
      // Fall back to PostgreSQL coordinates if Redis lookup fails
    }

    const rider = await prisma.rider.findUnique({
      where: { id: riderId },
      select: { currentLatitude: true, currentLongitude: true, lastSeenAt: true },
    });
    if (rider && rider.currentLatitude !== null && rider.currentLongitude !== null) {
      return {
        latitude: rider.currentLatitude,
        longitude: rider.currentLongitude,
        updatedAt: (rider.lastSeenAt ?? new Date()).toISOString(),
      };
    }
    return null;
  }

  async findNearbyOnlineRiders(
    latitude: number,
    longitude: number,
    radiusKm: number
  ): Promise<NearbyRiderHit[]> {
    const redis = getRedis();
    const raw = (await redis.call(
      'GEOSEARCH',
      REDIS_KEYS.RIDER_GEO,
      'FROMLONLAT',
      String(longitude),
      String(latitude),
      'BYRADIUS',
      String(radiusKm),
      'km',
      'ASC',
      'WITHDIST',
      'WITHCOORD',
      'COUNT',
      '100'
    )) as Array<[string, string, [string, string]]>;

    if (!Array.isArray(raw) || raw.length === 0) {
      return [];
    }

    const cutoffMs = Date.now() - env.RIDER_OFFLINE_SECONDS * 1000;
    const pipeline = redis.pipeline();
    for (const entry of raw) {
      pipeline.get(REDIS_KEYS.riderLastSeen(entry[0]));
    }
    const lastSeenResults = await pipeline.exec();

    const hits: NearbyRiderHit[] = [];
    for (let i = 0; i < raw.length; i += 1) {
      const [riderId, distStr, [lngStr, latStr]] = raw[i];
      const lastSeenVal = lastSeenResults?.[i]?.[1] as string | null | undefined;
      if (!lastSeenVal || Number(lastSeenVal) < cutoffMs) {
        continue;
      }
      hits.push({
        riderId,
        distanceKm: Number(distStr),
        latitude: Number(latStr),
        longitude: Number(lngStr),
      });
    }

    return hits;
  }

  async markStaleRidersOffline(now = new Date()): Promise<number> {
    const cutoffMs = now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000;
    const cutoffDate = new Date(cutoffMs);
    const redis = getRedis();

    const staleRiderIds = await redis.zrangebyscore(
      REDIS_KEYS.RIDER_LAST_SEEN_ZSET,
      '-inf',
      cutoffMs
    );

    if (staleRiderIds.length > 0) {
      const pipeline = redis.pipeline();
      pipeline.zrem(REDIS_KEYS.RIDER_GEO, ...staleRiderIds);
      pipeline.zrem(REDIS_KEYS.RIDER_LAST_SEEN_ZSET, ...staleRiderIds);
      await pipeline.exec();
    }

    const updated = await prisma.rider.updateMany({
      where: {
        isOnline: true,
        OR: [{ lastSeenAt: { lt: cutoffDate } }, { lastSeenAt: null }],
      },
      data: { isOnline: false },
    });

    // Enforce retention policy on sampled RiderLocation history
    const retentionCutoff = new Date(
      now.getTime() - env.LOCATION_HISTORY_RETENTION_HOURS * 3600 * 1000
    );
    await prisma.riderLocation.deleteMany({
      where: { recordedAt: { lt: retentionCutoff } },
    });

    return updated.count;
  }

  async findActiveAssignedOrdersForRider(riderId: string) {
    return prisma.order.findMany({
      where: {
        riderId,
        status: { in: [OrderStatus.READY, OrderStatus.PICKED_UP] },
      },
      include: {
        restaurant: {
          select: { latitude: true, longitude: true, avgPrepMinutes: true },
        },
      },
    });
  }

  async findPendingOffersForRider(riderId: string) {
    return prisma.dispatchOffer.findMany({
      where: {
        riderId,
        status: OfferStatus.PENDING,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        orderId: true,
        expiresAt: true,
      },
    });
  }

  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { maxWait: 5000, timeout: 10000 });
  }
}

export const ridersRepository = new RidersRepository();
