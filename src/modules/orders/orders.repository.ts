import { OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';

export interface CreateOrderPersistenceInput {
  customerId: string;
  restaurantId: string;
  total: number;
  deliveryAddress: string;
  deliveryLatitude: number;
  deliveryLongitude: number;
  items: Array<{ name: string; quantity: number; unitPrice: number }>;
}

export class OrdersRepository {
  async findRestaurantById(restaurantId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.restaurant.findUnique({ where: { id: restaurantId } });
  }

  async findOrderById(orderId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.order.findUnique({
      where: { id: orderId },
      include: {
        items: true,
        payment: true,
        restaurant: {
          select: {
            id: true,
            name: true,
            address: true,
            latitude: true,
            longitude: true,
            avgPrepMinutes: true,
            isOpen: true,
          },
        },
        rider: {
          select: {
            id: true,
            userId: true,
            capacity: true,
            activeOrders: true,
            isOnline: true,
            lastSeenAt: true,
            currentLatitude: true,
            currentLongitude: true,
          },
        },
      },
    });
  }

  async lockOrderForUpdate(orderId: string, tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        customerId: string;
        restaurantId: string;
        riderId: string | null;
        status: OrderStatus;
        paymentStatus: PaymentStatus;
        total: number;
      }>
    >`SELECT "id", "customerId", "restaurantId", "riderId", "status", "paymentStatus", "total" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;

    return rows[0] ?? null;
  }

  async createOrderWithPayment(input: CreateOrderPersistenceInput, tx: Prisma.TransactionClient) {
    return tx.order.create({
      data: {
        customerId: input.customerId,
        restaurantId: input.restaurantId,
        status: OrderStatus.PLACED,
        paymentStatus: PaymentStatus.PENDING,
        total: input.total,
        deliveryAddress: input.deliveryAddress,
        deliveryLatitude: input.deliveryLatitude,
        deliveryLongitude: input.deliveryLongitude,
        items: {
          create: input.items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            unitPrice: item.unitPrice,
          })),
        },
        payment: {
          create: {
            amount: input.total,
            status: PaymentStatus.PENDING,
          },
        },
      },
      include: {
        items: true,
        payment: true,
      },
    });
  }

  async findIdempotencyRecord(
    userId: string,
    key: string,
    method: string,
    path: string,
    tx?: Prisma.TransactionClient
  ) {
    const db = tx ?? prisma;
    return db.idempotencyKey.findUnique({
      where: {
        userId_key_method_path: { userId, key, method, path },
      },
    });
  }

  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, {
      maxWait: 5000,
      timeout: 10000,
    });
  }
}

export const ordersRepository = new OrdersRepository();
