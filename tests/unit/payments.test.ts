import request from 'supertest';
import { PaymentStatus } from '@prisma/client';
import { createApp } from '../../src/app';
import { computeHmacSha256Hex } from '../../src/common/utils/crypto';
import { env } from '../../src/config/env';
import { paymentsRepository } from '../../src/modules/payments/payments.repository';

jest.mock('../../src/modules/payments/payments.repository', () => ({
  paymentsRepository: {
    runInTransaction: jest.fn(),
    findWebhookEvent: jest.fn(),
    recordWebhookEvent: jest.fn(),
    lockOrderForPayment: jest.fn(),
    updateOrderAndPaymentStatus: jest.fn(),
  },
}));

describe('Phase 5 Payment Webhook Security', () => {
  const app = createApp();
  const mockedRepo = paymentsRepository as jest.Mocked<typeof paymentsRepository>;

  function signPayload(bodyObj: unknown, timestamp = Math.floor(Date.now() / 1000)) {
    const raw = JSON.stringify(bodyObj);
    const sig = computeHmacSha256Hex(env.WEBHOOK_SECRET, `${timestamp}.${raw}`);
    return { raw, header: `t=${timestamp},v1=${sig}` };
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('accepts valid HMAC-SHA256 webhook and marks order paid', async () => {
    const payload = {
      id: 'evt_1',
      type: 'payment.succeeded',
      data: { order_id: 'order-1', amount: 250 },
    };
    const { raw, header } = signPayload(payload);

    mockedRepo.findWebhookEvent.mockResolvedValue(null);
    mockedRepo.runInTransaction.mockImplementation(async (fn) => fn({} as never));
    mockedRepo.recordWebhookEvent.mockResolvedValue({
      id: 'we-1',
      eventId: 'evt_1',
      eventType: 'payment.succeeded',
      payloadHash: 'hash',
      processedAt: new Date(),
    });
    mockedRepo.lockOrderForPayment.mockResolvedValue({
      id: 'order-1',
      total: 250,
      paymentStatus: PaymentStatus.PENDING,
    });
    mockedRepo.updateOrderAndPaymentStatus.mockResolvedValue(undefined);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      received: true,
      duplicate: false,
      eventId: 'evt_1',
      orderId: 'order-1',
      paymentStatus: 'SUCCEEDED',
    });
    expect(mockedRepo.updateOrderAndPaymentStatus).toHaveBeenCalledTimes(1);
  });

  it('rejects forged signature with 401', async () => {
    const payload = {
      id: 'evt_2',
      type: 'payment.succeeded',
      data: { order_id: 'order-1', amount: 250 },
    };
    const ts = Math.floor(Date.now() / 1000);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', `t=${ts},v1=${'a'.repeat(64)}`)
      .send(JSON.stringify(payload));

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_WEBHOOK_SIGNATURE');
  });

  it('rejects stale timestamp replay with 401', async () => {
    const payload = {
      id: 'evt_3',
      type: 'payment.succeeded',
      data: { order_id: 'order-1', amount: 250 },
    };
    const staleTs = Math.floor(Date.now() / 1000) - 3600;
    const { raw, header } = signPayload(payload, staleTs);

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(raw);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('WEBHOOK_TIMESTAMP_EXPIRED');
  });

  it('handles duplicate webhook event idempotently without repeating updates', async () => {
    const payload = {
      id: 'evt_dup',
      type: 'payment.succeeded',
      data: { order_id: 'order-1', amount: 250 },
    };
    const { raw, header } = signPayload(payload);

    mockedRepo.findWebhookEvent.mockResolvedValue({
      id: 'we-1',
      eventId: 'evt_dup',
      eventType: 'payment.succeeded',
      payloadHash: 'hash',
      processedAt: new Date(),
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(raw);

    expect(res.status).toBe(200);
    expect(res.body.duplicate).toBe(true);
    expect(mockedRepo.runInTransaction).not.toHaveBeenCalled();
  });

  it('rejects webhook when payment amount does not match order total', async () => {
    const payload = {
      id: 'evt_bad_amt',
      type: 'payment.succeeded',
      data: { order_id: 'order-1', amount: 100 },
    };
    const { raw, header } = signPayload(payload);

    mockedRepo.findWebhookEvent.mockResolvedValue(null);
    mockedRepo.runInTransaction.mockImplementation(async (fn) => fn({} as never));
    mockedRepo.recordWebhookEvent.mockResolvedValue({
      id: 'we-2',
      eventId: 'evt_bad_amt',
      eventType: 'payment.succeeded',
      payloadHash: 'hash',
      processedAt: new Date(),
    });
    mockedRepo.lockOrderForPayment.mockResolvedValue({
      id: 'order-1',
      total: 250,
      paymentStatus: PaymentStatus.PENDING,
    });

    const res = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(raw);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(mockedRepo.updateOrderAndPaymentStatus).not.toHaveBeenCalled();
  });
});
