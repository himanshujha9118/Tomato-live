import { OfferStatus, OrderStatus, PaymentStatus, Prisma, Role } from '@prisma/client';
import {
  ConflictError,
  ForbiddenError,
  NotFoundError,
  ValidationError,
} from '../../common/errors/AppError';
import { AuthUserPayload } from '../../common/middleware/auth';
import { hashRequestPayload } from '../../common/utils/crypto';
import { enqueueOrderDispatch } from '../../queues/queues';
import { notificationsService } from '../notifications/notifications.service';
import { ordersRepository } from './orders.repository';
import { CreateOrderInput, UpdateOrderStatusInput } from './orders.schema';

const LEGAL_TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  PLACED: [OrderStatus.ACCEPTED, OrderStatus.CANCELLED],
  ACCEPTED: [OrderStatus.READY, OrderStatus.CANCELLED],
  READY: [OrderStatus.PICKED_UP, OrderStatus.CANCELLED],
  PICKED_UP: [OrderStatus.DELIVERED],
  DELIVERED: [],
  CANCELLED: [],
};

export function isLegalOrderTransition(from: OrderStatus, to: OrderStatus): boolean {
  return LEGAL_TRANSITIONS[from]?.includes(to) ?? false;
}

export class OrdersService {
  async createOrder(
    actor: AuthUserPayload,
    idempotencyKey: string | undefined,
    input: CreateOrderInput
  ) {
    if (!idempotencyKey || idempotencyKey.trim().length === 0) {
      throw new ValidationError('Idempotency-Key header is required', [
        { field: 'Idempotency-Key', message: 'Header is required' },
      ]);
    }

    const key = idempotencyKey.trim();
    const method = 'POST';
    const path = '/api/orders';
    const requestHash = hashRequestPayload(input);

    // Check existing record fast-path first
    const existing = await ordersRepository.findIdempotencyRecord(actor.userId, key, method, path);
    if (existing) {
      return this.resolveExistingIdempotency(existing, requestHash);
    }

    try {
      const result = await ordersRepository.runInTransaction(async (tx) => {
        await tx.idempotencyKey.create({
          data: {
            userId: actor.userId,
            key,
            method,
            path,
            requestHash,
          },
        });

        const restaurant = await ordersRepository.findRestaurantById(input.restaurantId, tx);
        if (!restaurant) {
          throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
        }
        if (!restaurant.isOpen) {
          throw new ConflictError('Restaurant is currently closed', 'RESTAURANT_CLOSED');
        }

        const items =
          input.items && input.items.length > 0
            ? input.items
            : [{ name: 'Order Total', quantity: 1, unitPrice: input.total! }];

        const total = Number(
          items.reduce((sum, item) => sum + item.quantity * item.unitPrice, 0).toFixed(2)
        );

        const deliveryLatitude =
          input.deliveryLatitude ?? input.deliveryLocation?.lat ?? restaurant.latitude + 0.008;
        const deliveryLongitude =
          input.deliveryLongitude ?? input.deliveryLocation?.lng ?? restaurant.longitude + 0.008;

        const order = await ordersRepository.createOrderWithPayment(
          {
            customerId: actor.userId,
            restaurantId: restaurant.id,
            total,
            deliveryAddress: input.deliveryAddress ?? 'Customer Delivery Location',
            deliveryLatitude,
            deliveryLongitude,
            items,
          },
          tx
        );

        const responseBody = {
          id: order.id,
          customerId: order.customerId,
          restaurantId: order.restaurantId,
          riderId: order.riderId,
          status: order.status,
          paymentStatus: order.paymentStatus,
          total: order.total,
          deliveryAddress: order.deliveryAddress,
          deliveryLatitude: order.deliveryLatitude,
          deliveryLongitude: order.deliveryLongitude,
          items: order.items,
          createdAt: order.createdAt.toISOString(),
        };

        await tx.idempotencyKey.update({
          where: {
            userId_key_method_path: { userId: actor.userId, key, method, path },
          },
          data: {
            statusCode: 201,
            responseBody: responseBody as Prisma.InputJsonValue,
            completedAt: new Date(),
          },
        });

        return { statusCode: 201, body: responseBody };
      });

      return result;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const record = await this.waitForIdempotencyRecord(actor.userId, key, method, path);
        return this.resolveExistingIdempotency(record, requestHash);
      }
      throw err;
    }
  }

  private async waitForIdempotencyRecord(
    userId: string,
    key: string,
    method: string,
    path: string
  ) {
    for (let i = 0; i < 15; i += 1) {
      const rec = await ordersRepository.findIdempotencyRecord(userId, key, method, path);
      if (rec && rec.completedAt) {
        return rec;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    const rec = await ordersRepository.findIdempotencyRecord(userId, key, method, path);
    if (!rec) {
      throw new ConflictError('Idempotency key conflict; please retry', 'IDEMPOTENCY_CONFLICT');
    }
    return rec;
  }

  private resolveExistingIdempotency(
    record: {
      requestHash: string;
      statusCode: number | null;
      responseBody: Prisma.JsonValue | null;
      completedAt: Date | null;
    },
    requestHash: string
  ) {
    if (record.requestHash !== requestHash) {
      throw new ConflictError(
        'Idempotency-Key was already used with a different request payload',
        'IDEMPOTENCY_PAYLOAD_MISMATCH'
      );
    }
    if (!record.completedAt || !record.responseBody) {
      throw new ConflictError(
        'A concurrent request with this Idempotency-Key is still in progress',
        'IDEMPOTENCY_IN_PROGRESS'
      );
    }
    return {
      statusCode: record.statusCode ?? 201,
      body: record.responseBody as Record<string, unknown>,
    };
  }

  async getOrderById(actor: AuthUserPayload, orderId: string) {
    const order = await ordersRepository.findOrderById(orderId);
    if (!order) {
      throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
    }

    this.assertCanViewOrder(actor, order);
    return order;
  }

  private assertCanViewOrder(
    actor: AuthUserPayload,
    order: { customerId: string; restaurantId: string; riderId: string | null }
  ) {
    if (actor.role === Role.ADMIN) return;
    if (actor.role === Role.CUSTOMER && order.customerId === actor.userId) return;
    if (actor.role === Role.RESTAURANT && actor.restaurantId === order.restaurantId) return;
    if (actor.role === Role.RIDER && actor.riderId && order.riderId === actor.riderId) return;

    throw new ForbiddenError('You do not have access to this order', 'ORDER_ACCESS_DENIED');
  }

  async updateOrderStatus(
    actor: AuthUserPayload,
    orderId: string,
    input: UpdateOrderStatusInput
  ) {
    const targetStatus = input.status;

    const outcome = await ordersRepository.runInTransaction(async (tx) => {
      const locked = await ordersRepository.lockOrderForUpdate(orderId, tx);
      if (!locked) {
        throw new NotFoundError('Order not found', 'ORDER_NOT_FOUND');
      }

      // Authorization check before revealing/changing state
      this.assertRoleForStatusChange(actor, locked, targetStatus);

      // Idempotent repeat of current status
      if (locked.status === targetStatus) {
        const current = await ordersRepository.findOrderById(orderId, tx);
        return { order: current!, changed: false, shouldDispatch: false };
      }

      if (!isLegalOrderTransition(locked.status, targetStatus)) {
        throw new ConflictError(
          `Illegal order transition from ${locked.status} to ${targetStatus}`,
          'ILLEGAL_ORDER_TRANSITION'
        );
      }

      // Payment gate for restaurant acceptance and preparation completion
      if (
        (targetStatus === OrderStatus.ACCEPTED || targetStatus === OrderStatus.READY) &&
        locked.paymentStatus !== PaymentStatus.SUCCEEDED
      ) {
        throw new ConflictError(
          'Order payment must succeed before accepting or preparing the order',
          'PAYMENT_REQUIRED'
        );
      }

      const now = new Date();
      const updateData: Prisma.OrderUpdateInput = {
        status: targetStatus,
        version: { increment: 1 },
      };

      if (targetStatus === OrderStatus.ACCEPTED) updateData.acceptedAt = now;
      if (targetStatus === OrderStatus.READY) updateData.readyAt = now;
      if (targetStatus === OrderStatus.PICKED_UP) updateData.pickedUpAt = now;

      if (targetStatus === OrderStatus.DELIVERED) {
        updateData.deliveredAt = now;
        if (locked.riderId) {
          await tx.$executeRaw`
            UPDATE "Rider"
            SET "activeOrders" = GREATEST(0, "activeOrders" - 1),
                "updatedAt" = NOW()
            WHERE "id" = ${locked.riderId}
          `;
        }
      }

      if (targetStatus === OrderStatus.CANCELLED) {
        updateData.cancelledAt = now;
        updateData.cancellationReason = input.reason ?? 'Cancelled by user';

        if (locked.paymentStatus === PaymentStatus.SUCCEEDED) {
          updateData.paymentStatus = PaymentStatus.REFUNDED;
          await tx.payment.updateMany({
            where: { orderId },
            data: { status: PaymentStatus.REFUNDED },
          });
        }

        if (locked.riderId) {
          await tx.$executeRaw`
            UPDATE "Rider"
            SET "activeOrders" = GREATEST(0, "activeOrders" - 1),
                "updatedAt" = NOW()
            WHERE "id" = ${locked.riderId}
          `;
        }

        await tx.dispatchOffer.updateMany({
          where: { orderId, status: OfferStatus.PENDING },
          data: { status: OfferStatus.EXPIRED, respondedAt: now },
        });
      }

      const updated = await tx.order.update({
        where: { id: orderId },
        data: updateData,
        include: {
          items: true,
          payment: true,
        },
      });

      const shouldDispatch =
        targetStatus === OrderStatus.READY &&
        updated.paymentStatus === PaymentStatus.SUCCEEDED &&
        updated.riderId === null;

      return { order: updated, changed: true, shouldDispatch };
    });

    if (outcome.changed) {
      await notificationsService.notifyOrderStatus(orderId, outcome.order.status, {
        riderId: outcome.order.riderId,
      });
    }

    // Dispatch is triggered asynchronously AFTER transaction commit; never inside HTTP handler synchronously
    if (outcome.shouldDispatch) {
      await enqueueOrderDispatch(orderId, 1, []);
    }

    return outcome.order;
  }

  private assertRoleForStatusChange(
    actor: AuthUserPayload,
    order: { customerId: string; restaurantId: string; riderId: string | null; status: OrderStatus },
    targetStatus: OrderStatus
  ) {
    if (actor.role === Role.ADMIN) return;

    if (targetStatus === OrderStatus.ACCEPTED || targetStatus === OrderStatus.READY) {
      if (actor.role !== Role.RESTAURANT || actor.restaurantId !== order.restaurantId) {
        throw new ForbiddenError(
          'Only the owning restaurant can perform this transition',
          'RESTAURANT_OWNERSHIP_REQUIRED'
        );
      }
      return;
    }

    if (targetStatus === OrderStatus.PICKED_UP || targetStatus === OrderStatus.DELIVERED) {
      if (actor.role !== Role.RIDER || !actor.riderId || order.riderId !== actor.riderId) {
        throw new ForbiddenError(
          'Only the assigned rider can perform pickup or delivery transitions',
          'ASSIGNED_RIDER_REQUIRED'
        );
      }
      return;
    }

    if (targetStatus === OrderStatus.CANCELLED) {
      const isOwningCustomer = actor.role === Role.CUSTOMER && order.customerId === actor.userId;
      const isOwningRestaurant =
        actor.role === Role.RESTAURANT && actor.restaurantId === order.restaurantId;

      if (!isOwningCustomer && !isOwningRestaurant) {
        throw new ForbiddenError(
          'Not authorized to cancel this order',
          'CANCEL_FORBIDDEN'
        );
      }
      if (isOwningCustomer && order.status === OrderStatus.READY) {
        throw new ConflictError(
          'Customer cannot cancel an order after it is READY',
          'ILLEGAL_ORDER_TRANSITION'
        );
      }
      return;
    }

    throw new ConflictError(
      `Cannot transition order to ${targetStatus}`,
      'ILLEGAL_ORDER_TRANSITION'
    );
  }
}

export const ordersService = new OrdersService();
