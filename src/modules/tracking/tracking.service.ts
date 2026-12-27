import { Role } from '@prisma/client';
import { ForbiddenError, NotFoundError } from '../../common/errors/AppError';
import { AuthUserPayload } from '../../common/middleware/auth';
import { ordersRepository } from '../orders/orders.repository';
import { ridersRepository } from '../riders/riders.repository';
import { etaService } from './eta.service';

export class TrackingService {
  async getOrderTrackingSnapshot(actor: AuthUserPayload, orderId: string) {
    const order = await ordersRepository.findOrderById(orderId);
    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    this.assertCanTrackOrder(actor, order);

    const riderCoords = order.riderId
      ? await ridersRepository.getRiderLatestCoordinates(order.riderId)
      : null;

    const eta = etaService.calculateOrderEta({
      orderStatus: order.status,
      riderLat: riderCoords?.latitude ?? null,
      riderLng: riderCoords?.longitude ?? null,
      restaurantLat: order.restaurant.latitude,
      restaurantLng: order.restaurant.longitude,
      deliveryLat: order.deliveryLatitude,
      deliveryLng: order.deliveryLongitude,
      avgPrepMinutes: order.restaurant.avgPrepMinutes,
    });

    return {
      orderId: order.id,
      status: order.status,
      paymentStatus: order.paymentStatus,
      restaurant: {
        id: order.restaurant.id,
        name: order.restaurant.name,
        latitude: order.restaurant.latitude,
        longitude: order.restaurant.longitude,
      },
      delivery: {
        address: order.deliveryAddress,
        latitude: order.deliveryLatitude,
        longitude: order.deliveryLongitude,
      },
      rider: order.riderId
        ? {
            id: order.riderId,
            latitude: riderCoords?.latitude ?? null,
            longitude: riderCoords?.longitude ?? null,
            updatedAt: riderCoords?.updatedAt ?? null,
          }
        : null,
      eta,
      timestamp: new Date().toISOString(),
    };
  }

  private assertCanTrackOrder(
    actor: AuthUserPayload,
    order: { customerId: string; restaurantId: string; riderId: string | null }
  ): void {
    if (actor.role === Role.ADMIN) return;
    if (actor.role === Role.CUSTOMER && order.customerId === actor.userId) return;
    if (actor.role === Role.RESTAURANT && actor.restaurantId === order.restaurantId) return;
    if (actor.role === Role.RIDER && actor.riderId && order.riderId === actor.riderId) return;

    throw new ForbiddenError('Not authorized to track this order', 'TRACKING_ACCESS_DENIED');
  }
}

export const trackingService = new TrackingService();
