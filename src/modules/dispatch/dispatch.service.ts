import { OfferStatus, OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import {
  DispatchJobData,
  OfferExpiryJobData,
  enqueueOfferExpiry,
  enqueueOrderDispatch,
} from '../../queues/queues';
import { notificationsService } from '../notifications/notifications.service';
import { ridersRepository } from '../riders/riders.repository';

export interface DispatchOutcome {
  status:
    | 'OFFER_CREATED'
    | 'ALREADY_ASSIGNED'
    | 'NOT_ELIGIBLE_STATE'
    | 'PENDING_OFFER_EXISTS'
    | 'NO_RIDER_AVAILABLE';
  offerId?: string;
  riderId?: string;
  distanceKm?: number;
}

export class DispatchService {
  async processDispatchJob(data: DispatchJobData): Promise<DispatchOutcome> {
    const { orderId, attempt, excludedRiderIds } = data;
    const now = new Date();
    const onlineCutoff = new Date(now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000);

    // Fetch restaurant coordinates first to search Redis GEO before taking DB row lock
    const orderPreview = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: { select: { latitude: true, longitude: true } },
      },
    });

    if (!orderPreview) {
      return { status: 'NOT_ELIGIBLE_STATE' };
    }

    const nearbyHits = await ridersRepository.findNearbyOnlineRiders(
      orderPreview.restaurant.latitude,
      orderPreview.restaurant.longitude,
      env.DISPATCH_RADIUS_KM
    );

    const hitDistanceMap = new Map<string, number>();
    for (const hit of nearbyHits) {
      if (!excludedRiderIds.includes(hit.riderId)) {
        hitDistanceMap.set(hit.riderId, hit.distanceKm);
      }
    }

    const candidateIds = Array.from(hitDistanceMap.keys());

    const txOutcome = await prisma.$transaction(async (tx) => {
      const lockedOrders = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          paymentStatus: PaymentStatus;
          riderId: string | null;
        }>
      >`SELECT "id", "status", "paymentStatus", "riderId" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;

      const order = lockedOrders[0];
      if (!order) {
        return { status: 'NOT_ELIGIBLE_STATE' as const };
      }
      if (order.riderId !== null) {
        return { status: 'ALREADY_ASSIGNED' as const };
      }
      if (order.status !== OrderStatus.READY || order.paymentStatus !== PaymentStatus.SUCCEEDED) {
        return { status: 'NOT_ELIGIBLE_STATE' as const };
      }

      // Expire any stale pending offers for this order whose deadline has already passed
      await tx.dispatchOffer.updateMany({
        where: {
          orderId,
          status: OfferStatus.PENDING,
          expiresAt: { lte: now },
        },
        data: {
          status: OfferStatus.EXPIRED,
          respondedAt: now,
        },
      });

      const activeOffer = await tx.dispatchOffer.findFirst({
        where: {
          orderId,
          status: OfferStatus.PENDING,
          expiresAt: { gt: now },
        },
      });

      if (activeOffer) {
        return { status: 'PENDING_OFFER_EXISTS' as const, offerId: activeOffer.id };
      }

      if (candidateIds.length === 0) {
        return { status: 'NO_RIDER_AVAILABLE' as const };
      }

      // Query candidate riders who are online, fresh, under capacity, and have no other active pending offer
      const eligibleRiders = await tx.rider.findMany({
        where: {
          id: { in: candidateIds },
          isOnline: true,
          lastSeenAt: { gte: onlineCutoff },
          offers: {
            none: {
              status: OfferStatus.PENDING,
              expiresAt: { gt: now },
            },
          },
        },
        select: {
          id: true,
          capacity: true,
          activeOrders: true,
        },
      });

      const rankedRiders = eligibleRiders
        .filter((r) => r.activeOrders < r.capacity)
        .sort((a, b) => {
          const distA = hitDistanceMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
          const distB = hitDistanceMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
          if (Math.abs(distA - distB) > 0.001) {
            return distA - distB;
          }
          return a.activeOrders - b.activeOrders;
        });

      const selected = rankedRiders[0];
      if (!selected) {
        return { status: 'NO_RIDER_AVAILABLE' as const };
      }

      const distanceKm = hitDistanceMap.get(selected.id) ?? null;
      const expiresAt = new Date(now.getTime() + env.OFFER_TIMEOUT_SECONDS * 1000);

      try {
        const offer = await tx.dispatchOffer.create({
          data: {
            orderId,
            riderId: selected.id,
            status: OfferStatus.PENDING,
            distanceKm,
            expiresAt,
          },
        });

        return {
          status: 'OFFER_CREATED' as const,
          offerId: offer.id,
          riderId: selected.id,
          distanceKm: distanceKm ?? undefined,
          expiresAt,
        };
      } catch (err) {
        // Guard against concurrent worker creating a PENDING offer via partial unique index
        if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
          return { status: 'PENDING_OFFER_EXISTS' as const };
        }
        throw err;
      }
    });

    if (txOutcome.status === 'OFFER_CREATED' && txOutcome.offerId && txOutcome.riderId) {
      await enqueueOfferExpiry({
        offerId: txOutcome.offerId,
        orderId,
        riderId: txOutcome.riderId,
        attempt,
        excludedRiderIds,
      });

      await notificationsService.notifyRiderOffer(
        txOutcome.riderId,
        txOutcome.offerId,
        orderId,
        txOutcome.expiresAt
      );

      logger.info(
        {
          orderId,
          offerId: txOutcome.offerId,
          riderId: txOutcome.riderId,
          distanceKm: txOutcome.distanceKm,
          attempt,
        },
        'Dispatch offer created for nearest eligible rider'
      );
    } else if (txOutcome.status === 'NO_RIDER_AVAILABLE' && attempt < 5) {
      // Schedule a delayed retry so orders waiting during surge/low supply can still be matched
      const nextAttempt = attempt + 1;
      await enqueueOrderDispatch(orderId, nextAttempt, [], 5000);
    }

    return {
      status: txOutcome.status,
      offerId: txOutcome.offerId,
      riderId: txOutcome.riderId,
      distanceKm: txOutcome.distanceKm,
    };
  }

  async processOfferExpiryJob(data: OfferExpiryJobData): Promise<{ expired: boolean; redispatched: boolean }> {
    const now = new Date();

    const result = await prisma.$transaction(async (tx) => {
      const offerRows = await tx.$queryRaw<
        Array<{ id: string; orderId: string; riderId: string; status: OfferStatus; expiresAt: Date }>
      >`SELECT "id", "orderId", "riderId", "status", "expiresAt" FROM "DispatchOffer" WHERE "id" = ${data.offerId} FOR UPDATE`;

      const offer = offerRows[0];
      if (!offer || offer.status !== OfferStatus.PENDING) {
        return { expired: false, shouldRedispatch: false };
      }

      if (offer.expiresAt > now) {
        return { expired: false, shouldRedispatch: false };
      }

      const orderRows = await tx.$queryRaw<
        Array<{ id: string; status: OrderStatus; paymentStatus: PaymentStatus; riderId: string | null }>
      >`SELECT "id", "status", "paymentStatus", "riderId" FROM "Order" WHERE "id" = ${offer.orderId} FOR UPDATE`;

      const order = orderRows[0];

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: {
          status: OfferStatus.EXPIRED,
          respondedAt: now,
        },
      });

      const shouldRedispatch = Boolean(
        order &&
          order.status === OrderStatus.READY &&
          order.paymentStatus === PaymentStatus.SUCCEEDED &&
          order.riderId === null
      );

      return { expired: true, shouldRedispatch };
    });

    if (result.shouldRedispatch) {
      const nextExcluded = Array.from(new Set([...data.excludedRiderIds, data.riderId]));
      await enqueueOrderDispatch(data.orderId, data.attempt + 1, nextExcluded);
    }

    return {
      expired: result.expired,
      redispatched: result.shouldRedispatch,
    };
  }
}

export const dispatchService = new DispatchService();
