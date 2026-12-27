import { DelayCategory, OrderStatus } from '@prisma/client';
import { prisma } from '../../config/database';
import { env } from '../../config/env';
import { ridersRepository } from '../riders/riders.repository';
import { etaService } from '../tracking/eta.service';

export class SupportToolsService {
  async getOrderStatus(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      select: {
        id: true,
        status: true,
        paymentStatus: true,
        total: true,
        riderId: true,
        placedAt: true,
        acceptedAt: true,
        readyAt: true,
        pickedUpAt: true,
        deliveredAt: true,
        cancelledAt: true,
        cancellationReason: true,
      },
    });

    if (!order) {
      return { available: false, message: 'Order not found' };
    }

    return {
      available: true,
      orderId: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      total: order.total,
      hasAssignedRider: Boolean(order.riderId),
      placedAt: order.placedAt.toISOString(),
      acceptedAt: order.acceptedAt?.toISOString() ?? null,
      readyAt: order.readyAt?.toISOString() ?? null,
      pickedUpAt: order.pickedUpAt?.toISOString() ?? null,
      deliveredAt: order.deliveredAt?.toISOString() ?? null,
      cancelledAt: order.cancelledAt?.toISOString() ?? null,
    };
  }

  async getRiderLocation(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        rider: {
          select: {
            id: true,
            isOnline: true,
            lastSeenAt: true,
            currentLatitude: true,
            currentLongitude: true,
          },
        },
      },
    });

    if (!order || !order.riderId || !order.rider) {
      return {
        available: false,
        message: 'No rider is currently assigned to this order.',
      };
    }

    const latest = await ridersRepository.getRiderLatestCoordinates(order.riderId);
    if (!latest) {
      return {
        available: false,
        riderId: order.riderId,
        isOnline: order.rider.isOnline,
        message: 'Rider coordinates are currently unavailable.',
      };
    }

    return {
      available: true,
      riderId: order.riderId,
      isOnline: order.rider.isOnline,
      latitude: latest.latitude,
      longitude: latest.longitude,
      updatedAt: latest.updatedAt,
    };
  }

  async getEstimatedDelivery(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: { latitude: true, longitude: true, avgPrepMinutes: true },
        },
      },
    });

    if (!order) {
      return { available: false, message: 'Order not found' };
    }
    if (order.status === OrderStatus.CANCELLED) {
      return { available: false, message: 'Order has been cancelled; no delivery estimate.' };
    }

    const coords = order.riderId
      ? await ridersRepository.getRiderLatestCoordinates(order.riderId)
      : null;

    const eta = etaService.calculateOrderEta({
      orderStatus: order.status,
      riderLat: coords?.latitude ?? null,
      riderLng: coords?.longitude ?? null,
      restaurantLat: order.restaurant.latitude,
      restaurantLng: order.restaurant.longitude,
      deliveryLat: order.deliveryLatitude,
      deliveryLng: order.deliveryLongitude,
      avgPrepMinutes: order.restaurant.avgPrepMinutes,
    });

    return {
      available: true,
      ...eta,
    };
  }

  async getRestaurantStatus(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: {
          select: {
            id: true,
            name: true,
            isOpen: true,
            avgPrepMinutes: true,
            address: true,
          },
        },
      },
    });

    if (!order) {
      return { available: false, message: 'Order not found' };
    }

    return {
      available: true,
      restaurantId: order.restaurant.id,
      name: order.restaurant.name,
      isOpen: order.restaurant.isOpen,
      avgPrepMinutes: order.restaurant.avgPrepMinutes,
      address: order.restaurant.address,
    };
  }

  async classifyDelayReason(orderId: string) {
    const order = await prisma.order.findUnique({
      where: { id: orderId },
      include: {
        restaurant: true,
        rider: true,
        offers: {
          orderBy: { createdAt: 'desc' },
          take: 10,
        },
      },
    });

    if (!order) {
      return { available: false, message: 'Order not found' };
    }

    const now = new Date();
    let category: DelayCategory = DelayCategory.UNKNOWN;
    let reason = 'No significant delay detected based on current order milestones.';
    let confidence = 0.7;

    if (order.status === OrderStatus.PLACED || order.status === OrderStatus.ACCEPTED) {
      const elapsedMinutes = (now.getTime() - order.placedAt.getTime()) / 60000;
      const threshold = order.restaurant.avgPrepMinutes + 5;
      if (elapsedMinutes > threshold) {
        category = DelayCategory.RESTAURANT_PREPARATION_DELAY;
        confidence = 0.9;
        reason = `Order has been in ${order.status} for ${Math.round(elapsedMinutes)} minutes, exceeding the restaurant's ${order.restaurant.avgPrepMinutes}-minute average preparation time.`;
      }
    } else if (order.status === OrderStatus.READY && !order.riderId) {
      const [unassignedReadyCount, onlineRidersCount] = await Promise.all([
        prisma.order.count({
          where: { status: OrderStatus.READY, riderId: null },
        }),
        prisma.rider.count({
          where: {
            isOnline: true,
            lastSeenAt: { gte: new Date(now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000) },
          },
        }),
      ]);

      if (onlineRidersCount === 0 || order.offers.length === 0) {
        category = DelayCategory.RIDER_UNAVAILABLE;
        confidence = 0.92;
        reason = 'Order is ready for pickup, but no eligible online rider is currently available nearby.';
      } else if (unassignedReadyCount > onlineRidersCount) {
        category = DelayCategory.HIGH_DEMAND;
        confidence = 0.88;
        reason = `High delivery demand (${unassignedReadyCount} ready orders waiting for ${onlineRidersCount} online riders).`;
      } else {
        category = DelayCategory.RIDER_UNAVAILABLE;
        confidence = 0.82;
        reason = `Order is awaiting rider acceptance after ${order.offers.length} dispatch attempt(s).`;
      }
    } else if (order.rider) {
      const staleCutoff = new Date(now.getTime() - env.RIDER_OFFLINE_SECONDS * 1000);
      if (!order.rider.isOnline || !order.rider.lastSeenAt || order.rider.lastSeenAt < staleCutoff) {
        category = DelayCategory.RIDER_INACTIVE;
        confidence = 0.94;
        reason = 'Assigned rider has not sent a recent GPS heartbeat and is currently marked inactive/offline.';
      } else if (order.status === OrderStatus.PICKED_UP && order.pickedUpAt) {
        const coords = await ridersRepository.getRiderLatestCoordinates(order.rider.id);
        const eta = etaService.calculateOrderEta({
          orderStatus: order.status,
          riderLat: coords?.latitude ?? null,
          riderLng: coords?.longitude ?? null,
          restaurantLat: order.restaurant.latitude,
          restaurantLng: order.restaurant.longitude,
          deliveryLat: order.deliveryLatitude,
          deliveryLng: order.deliveryLongitude,
        });
        const elapsedSincePickup = (now.getTime() - order.pickedUpAt.getTime()) / 60000;
        if (elapsedSincePickup > Math.max(10, eta.etaMinutes * 1.5)) {
          category = DelayCategory.TRAFFIC_DELAY;
          confidence = 0.85;
          reason = `Order has been in transit for ${Math.round(elapsedSincePickup)} minutes, likely due to road traffic or routing conditions.`;
        }
      }
    }

    const saved = await prisma.delayClassification.create({
      data: {
        orderId: order.id,
        category,
        confidence,
        reason,
        metadata: {
          orderStatus: order.status,
          paymentStatus: order.paymentStatus,
          hasRider: Boolean(order.riderId),
          evaluatedAt: now.toISOString(),
        },
      },
    });

    return {
      available: true,
      classificationId: saved.id,
      orderId: order.id,
      category: saved.category,
      confidence: saved.confidence,
      reason: saved.reason,
    };
  }
}

export const supportToolsService = new SupportToolsService();
