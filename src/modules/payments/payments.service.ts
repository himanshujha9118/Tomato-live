import { PaymentStatus, Prisma } from '@prisma/client';
import {
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../common/errors/AppError';
import {
  computeHmacSha256Hex,
  hashRequestPayload,
  timingSafeHexCompare,
} from '../../common/utils/crypto';
import { env } from '../../config/env';
import { paymentsRepository } from './payments.repository';
import { PaymentWebhookInput } from './payments.schema';

export function parseSignatureHeader(header: string | undefined): { timestamp: number; signature: string } {
  if (!header) {
    throw new UnauthorizedError('Missing X-Signature header', 'MISSING_WEBHOOK_SIGNATURE');
  }

  const parts = header.split(',').map((part) => part.trim());
  let timestampStr: string | undefined;
  let sigHex: string | undefined;

  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k === 't') timestampStr = v;
    if (k === 'v1') sigHex = v;
  }

  if (!timestampStr || !sigHex || !/^\d+$/.test(timestampStr)) {
    throw new UnauthorizedError('Malformed X-Signature header', 'INVALID_WEBHOOK_SIGNATURE');
  }

  return {
    timestamp: Number(timestampStr),
    signature: sigHex,
  };
}

export function verifyWebhookSignature(
  rawBody: Buffer | undefined,
  signatureHeader: string | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
): void {
  if (!rawBody || rawBody.length === 0) {
    throw new UnauthorizedError('Missing raw webhook payload', 'INVALID_WEBHOOK_SIGNATURE');
  }

  const { timestamp, signature } = parseSignatureHeader(signatureHeader);

  if (Math.abs(nowSeconds - timestamp) > env.WEBHOOK_TOLERANCE_SECONDS) {
    throw new UnauthorizedError(
      'Webhook timestamp is outside the allowed tolerance window',
      'WEBHOOK_TIMESTAMP_EXPIRED'
    );
  }

  const signedPayload = `${timestamp}.${rawBody.toString('utf8')}`;
  const expectedSig = computeHmacSha256Hex(env.WEBHOOK_SECRET, signedPayload);

  if (!timingSafeHexCompare(expectedSig, signature)) {
    throw new UnauthorizedError('Invalid webhook signature', 'INVALID_WEBHOOK_SIGNATURE');
  }
}

export class PaymentsService {
  async handleWebhook(
    rawBody: Buffer | undefined,
    signatureHeader: string | undefined,
    payload: PaymentWebhookInput
  ) {
    verifyWebhookSignature(rawBody, signatureHeader);

    const payloadHash = hashRequestPayload(payload);
    const existing = await paymentsRepository.findWebhookEvent(payload.id);
    if (existing) {
      return {
        received: true,
        duplicate: true,
        eventId: payload.id,
        orderId: payload.data.order_id,
      };
    }

    try {
      const result = await paymentsRepository.runInTransaction(async (tx) => {
        await paymentsRepository.recordWebhookEvent(
          {
            eventId: payload.id,
            eventType: payload.type,
            payloadHash,
          },
          tx
        );

        const order = await paymentsRepository.lockOrderForPayment(payload.data.order_id, tx);
        if (!order) {
          throw new NotFoundError('Order not found for payment webhook', 'ORDER_NOT_FOUND');
        }

        if (Math.abs(payload.data.amount - order.total) > 0.01) {
          throw new ValidationError(
            `Payment amount (${payload.data.amount}) does not match order total (${order.total})`,
            [{ field: 'data.amount', message: 'Amount mismatch' }]
          );
        }

        const nextPaymentStatus =
          payload.type === 'payment.succeeded' ? PaymentStatus.SUCCEEDED : PaymentStatus.FAILED;

        if (order.paymentStatus !== PaymentStatus.SUCCEEDED) {
          await paymentsRepository.updateOrderAndPaymentStatus(
            order.id,
            nextPaymentStatus,
            payload.data.provider_reference ?? payload.id,
            tx
          );
        }

        return {
          received: true,
          duplicate: false,
          eventId: payload.id,
          orderId: order.id,
          paymentStatus:
            order.paymentStatus === PaymentStatus.SUCCEEDED
              ? PaymentStatus.SUCCEEDED
              : nextPaymentStatus,
        };
      });

      return result;
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        return {
          received: true,
          duplicate: true,
          eventId: payload.id,
          orderId: payload.data.order_id,
        };
      }
      throw err;
    }
  }
}

export const paymentsService = new PaymentsService();
