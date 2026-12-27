import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
} from '../../common/errors/AppError';
import { AuthUserPayload } from '../../common/middleware/auth';
import { env } from '../../config/env';
import { enqueueOrderDispatch } from '../../queues/queues';
import { notificationsService } from '../notifications/notifications.service';
import { etaService } from '../tracking/eta.service';
import { ridersRepository } from './riders.repository';
import { UpdateLocationInput } from './riders.schema';

export class RidersService {
  private assertRiderOwnership(actor: AuthUserPayload, riderId: string): void {
    if (actor.role === Role.ADMIN) return;
    if (actor.role === Role.RIDER && actor.riderId === riderId) return;
    throw new ForbiddenError(
      'You can only access your own rider resources',
      'RIDER_OWNERSHIP_REQUIRED'
    );
  }

  async updateLocation(actor: AuthUserPayload, riderId: string, input: UpdateLocationInput) {
    this.assertRiderOwnership(actor, riderId);

    const rider = await ridersRepository.findRiderById(riderId);
    if (!rider) {
      throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
    }

    const now = new Date();
    const wasOffline = !rider.isOnline;

    await ridersRepository.recordLocationInRedis(riderId, input.latitude, input.longitude, now);
    await ridersRepository.syncRiderLocationToPostgresIfNeeded(
      riderId,
      input.latitude,
      input.longitude,
      wasOffline,
      now
    );

    const activeOrders = await ridersRepository.findActiveAssignedOrdersForRider(riderId);
    for (const order of activeOrders) {
      const eta = etaService.calculateOrderEta(
        {
          orderStatus: order.status,
          riderLat: input.latitude,
          riderLng: input.longitude,
          restaurantLat: order.restaurant.latitude,
          restaurantLng: order.restaurant.longitude,
          deliveryLat: order.deliveryLatitude,
          deliveryLng: order.deliveryLongitude,
          avgPrepMinutes: order.restaurant.avgPrepMinutes,
        },
        now
      );

      await notificationsService.publish({
        type: 'rider:location',
        orderId: order.id,
        riderId,
        payload: {
          orderId: order.id,
          riderId,
          status: order.status,
          latitude: input.latitude,
          longitude: input.longitude,
          timestamp: now.toISOString(),
          eta,
        },
      });

      await notificationsService.publish({
        type: 'order:eta',
        orderId: order.id,
        riderId,
        payload: {
          orderId: order.id,
          status: order.status,
          timestamp: now.toISOString(),
          ...eta,
        },
      });
    }

    return {
      riderId,
      isOnline: true,
      latitude: input.latitude,
      longitude: input.longitude,
      lastSeenAt: now.toISOString(),
      activeOrdersNotified: activeOrders.length,
    };
  }

  async getPendingOffers(actor: AuthUserPayload, riderId: string) {
    this.assertRiderOwnership(actor, riderId);

    const rider = await ridersRepository.findRiderById(riderId);
    if (!rider) {
      throw new NotFoundError('Rider not found', 'RIDER_NOT_FOUND');
    }

    const offers = await ridersRepository.findPendingOffersForRider(riderId);
    return {
      offers: offers.map((offer) => ({
        offer_id: offer.id,
        order_id: offer.orderId,
      })),
    };
  }

  async acceptOffer(actor: AuthUserPayload, riderId: string, offerId: string) {
    this.assertRiderOwnership(actor, riderId);
    const now = new Date();
    const onlineCutoff = new Date(now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000);

    const outcome = await ridersRepository.runInTransaction(async (tx) => {
      const offerRows = await tx.$queryRaw<
        Array<{
          id: string;
          orderId: string;
          riderId: string;
          status: OfferStatus;
          expiresAt: Date;
        }>
      >`SELECT "id", "orderId", "riderId", "status", "expiresAt" FROM "DispatchOffer" WHERE "id" = ${offerId} FOR UPDATE`;

      const offer = offerRows[0];
      if (!offer) {
        return { kind: 'NOT_FOUND' as const, message: 'Dispatch offer not found', code: 'OFFER_NOT_FOUND' };
      }
      if (offer.riderId !== riderId) {
        return {
          kind: 'FORBIDDEN' as const,
          message: 'This offer does not belong to the rider',
          code: 'OFFER_OWNERSHIP_REQUIRED',
        };
      }

      const orderRows = await tx.$queryRaw<
        Array<{
          id: string;
          status: OrderStatus;
          paymentStatus: PaymentStatus;
          riderId: string | null;
        }>
      >`SELECT "id", "status", "paymentStatus", "riderId" FROM "Order" WHERE "id" = ${offer.orderId} FOR UPDATE`;

      const order = orderRows[0];
      if (!order) {
        return { kind: 'NOT_FOUND' as const, message: 'Order not found', code: 'ORDER_NOT_FOUND' };
      }

      const riderRows = await tx.$queryRaw<
        Array<{
          id: string;
          capacity: number;
          activeOrders: number;
          isOnline: boolean;
          lastSeenAt: Date | null;
        }>
      >`SELECT "id", "capacity", "activeOrders", "isOnline", "lastSeenAt" FROM "Rider" WHERE "id" = ${riderId} FOR UPDATE`;

      const rider = riderRows[0];
      if (!rider) {
        return { kind: 'NOT_FOUND' as const, message: 'Rider not found', code: 'RIDER_NOT_FOUND' };
      }

      if (offer.status === OfferStatus.EXPIRED) {
        return { kind: 'CONFLICT' as const, message: 'Dispatch offer has expired', code: 'OFFER_EXPIRED' };
      }
      if (offer.status !== OfferStatus.PENDING) {
        return {
          kind: 'CONFLICT' as const,
          message: `Dispatch offer is already ${offer.status}`,
          code: 'OFFER_NOT_PENDING',
        };
      }

      if (now > offer.expiresAt) {
        await tx.dispatchOffer.update({
          where: { id: offer.id },
          data: { status: OfferStatus.EXPIRED, respondedAt: now },
        });
        return {
          kind: 'CONFLICT' as const,
          message: 'Dispatch offer has expired',
          code: 'OFFER_EXPIRED',
          shouldRedispatch:
            order.status === OrderStatus.READY &&
            order.paymentStatus === PaymentStatus.SUCCEEDED &&
            order.riderId === null,
          orderId: order.id,
        };
      }

      if (order.riderId !== null || order.status !== OrderStatus.READY || order.paymentStatus !== PaymentStatus.SUCCEEDED) {
        return {
          kind: 'CONFLICT' as const,
          message: 'Order is no longer available for assignment',
          code: 'ORDER_UNAVAILABLE',
        };
      }

      if (!rider.isOnline || !rider.lastSeenAt || rider.lastSeenAt < onlineCutoff) {
        return {
          kind: 'CONFLICT' as const,
          message: 'Rider is offline or location ping is stale',
          code: 'RIDER_OFFLINE',
        };
      }

      if (rider.activeOrders >= rider.capacity) {
        return {
          kind: 'CONFLICT' as const,
          message: 'Rider has reached maximum carrying capacity',
          code: 'RIDER_CAPACITY_EXCEEDED',
        };
      }

      const riderUpdated = await tx.$executeRaw`
        UPDATE "Rider"
        SET "activeOrders" = "activeOrders" + 1,
            "updatedAt" = NOW()
        WHERE "id" = ${riderId} AND "activeOrders" < "capacity"
      `;
      if (riderUpdated !== 1) {
        return {
          kind: 'CONFLICT' as const,
          message: 'Rider has reached maximum carrying capacity',
          code: 'RIDER_CAPACITY_EXCEEDED',
        };
      }

      const orderUpdated = await tx.$executeRaw`
        UPDATE "Order"
        SET "riderId" = ${riderId},
            "version" = "version" + 1,
            "updatedAt" = NOW()
        WHERE "id" = ${order.id} AND "riderId" IS NULL AND "status" = 'READY'
      `;
      if (orderUpdated !== 1) {
        throw new ConflictError('Order already assigned to another rider', 'ORDER_ALREADY_ASSIGNED');
      }

      const offerUpdated = await tx.$executeRaw`
        UPDATE "DispatchOffer"
        SET "status" = 'ACCEPTED',
            "acceptedAt" = ${now},
            "respondedAt" = ${now}
        WHERE "id" = ${offer.id} AND "status" = 'PENDING'
      `;
      if (offerUpdated !== 1) {
        throw new ConflictError('Offer could not be accepted', 'OFFER_NOT_PENDING');
      }

      return {
        kind: 'ACCEPTED' as const,
        offerId: offer.id,
        orderId: order.id,
        riderId,
        acceptedAt: now.toISOString(),
      };
    });

    if (outcome.kind === 'NOT_FOUND') {
      throw new NotFoundError(outcome.message, outcome.code);
    }
    if (outcome.kind === 'FORBIDDEN') {
      throw new ForbiddenError(outcome.message, outcome.code);
    }
    if (outcome.kind === 'CONFLICT') {
      if ('shouldRedispatch' in outcome && outcome.shouldRedispatch && outcome.orderId) {
        await enqueueOrderDispatch(outcome.orderId, 1, [riderId]);
      }
      throw new ConflictError(outcome.message, outcome.code);
    }

    await notificationsService.notifyOrderStatus(outcome.orderId, OrderStatus.READY, {
      riderId: outcome.riderId,
      assigned: true,
    });

    return {
      offer_id: outcome.offerId,
      order_id: outcome.orderId,
      rider_id: outcome.riderId,
      status: OfferStatus.ACCEPTED,
      acceptedAt: outcome.acceptedAt,
    };
  }

  async rejectOffer(actor: AuthUserPayload, riderId: string, offerId: string) {
    this.assertRiderOwnership(actor, riderId);
    const now = new Date();

    const result = await ridersRepository.runInTransaction(async (tx) => {
      const offerRows = await tx.$queryRaw<
        Array<{ id: string; orderId: string; riderId: string; status: OfferStatus }>
      >`SELECT "id", "orderId", "riderId", "status" FROM "DispatchOffer" WHERE "id" = ${offerId} FOR UPDATE`;

      const offer = offerRows[0];
      if (!offer) {
        throw new NotFoundError('Dispatch offer not found', 'OFFER_NOT_FOUND');
      }
      if (offer.riderId !== riderId) {
        throw new ForbiddenError('This offer does not belong to the rider', 'OFFER_OWNERSHIP_REQUIRED');
      }
      if (offer.status !== OfferStatus.PENDING) {
        throw new ConflictError(`Offer is already ${offer.status}`, 'OFFER_NOT_PENDING');
      }

      await tx.dispatchOffer.update({
        where: { id: offer.id },
        data: { status: OfferStatus.REJECTED, respondedAt: now },
      });

      const order = await tx.order.findUnique({
        where: { id: offer.orderId },
        select: { status: true, paymentStatus: true, riderId: true },
      });

      const shouldRedispatch = Boolean(
        order &&
          order.status === OrderStatus.READY &&
          order.paymentStatus === PaymentStatus.SUCCEEDED &&
          order.riderId === null
      );

      return { offerId: offer.id, orderId: offer.orderId, shouldRedispatch };
    });

    if (result.shouldRedispatch) {
      await enqueueOrderDispatch(result.orderId, 1, [riderId]);
    }

    return {
      offer_id: result.offerId,
      order_id: result.orderId,
      status: OfferStatus.REJECTED,
    };
  }
}

export const ridersService = new RidersService();
