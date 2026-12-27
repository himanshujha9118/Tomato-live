import { PaymentStatus, Prisma } from '@prisma/client';
import { prisma } from '../../config/database';

export class PaymentsRepository {
  async runInTransaction<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    return prisma.$transaction(fn, { maxWait: 5000, timeout: 10000 });
  }

  async findWebhookEvent(eventId: string, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.webhookEvent.findUnique({ where: { eventId } });
  }

  async recordWebhookEvent(
    data: { eventId: string; eventType: string; payloadHash: string },
    tx: Prisma.TransactionClient
  ) {
    return tx.webhookEvent.create({ data });
  }

  async lockOrderForPayment(orderId: string, tx: Prisma.TransactionClient) {
    const rows = await tx.$queryRaw<
      Array<{ id: string; total: number; paymentStatus: PaymentStatus }>
    >`SELECT "id", "total", "paymentStatus" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;
    return rows[0] ?? null;
  }

  async updateOrderAndPaymentStatus(
    orderId: string,
    status: PaymentStatus,
    providerReference: string,
    tx: Prisma.TransactionClient
  ) {
    await tx.order.update({
      where: { id: orderId },
      data: { paymentStatus: status },
    });

    await tx.payment.upsert({
      where: { orderId },
      update: {
        status,
        providerReference,
        ...(status === PaymentStatus.SUCCEEDED ? { paidAt: new Date() } : {}),
      },
      create: {
        orderId,
        amount: 0,
        status,
        providerReference,
        ...(status === PaymentStatus.SUCCEEDED ? { paidAt: new Date() } : {}),
      },
    });
  }
}

export const paymentsRepository = new PaymentsRepository();
