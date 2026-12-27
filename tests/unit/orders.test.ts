import { OrderStatus, PaymentStatus, Role } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { hashRequestPayload } from '../../src/common/utils/crypto';
import { ordersRepository } from '../../src/modules/orders/orders.repository';
import { enqueueOrderDispatch } from '../../src/queues/queues';

jest.mock('../../src/modules/orders/orders.repository', () => ({
  ordersRepository: {
    findRestaurantById: jest.fn(),
    findOrderById: jest.fn(),
    lockOrderForUpdate: jest.fn(),
    createOrderWithPayment: jest.fn(),
    findIdempotencyRecord: jest.fn(),
    runInTransaction: jest.fn(),
  },
}));

jest.mock('../../src/queues/queues', () => ({
  enqueueOrderDispatch: jest.fn().mockResolvedValue(undefined),
}));

describe('Phase 4 Orders, Idempotency & State Machine', () => {
  const app = createApp();
  const mockedRepo = ordersRepository as jest.Mocked<typeof ordersRepository>;
  const mockedEnqueue = enqueueOrderDispatch as jest.Mock;

  const customerToken = signAccessToken({
    userId: 'cust-1',
    email: 'cust@example.com',
    role: Role.CUSTOMER,
  });

  const restaurantToken = signAccessToken({
    userId: 'rest-user-1',
    email: 'rest@example.com',
    role: Role.RESTAURANT,
    restaurantId: 'rest-1',
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('requires Idempotency-Key header on POST /api/orders', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({
        restaurantId: 'rest-1',
        items: [{ name: 'Biryani', quantity: 1, unitPrice: 250 }],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('replays original order response on repeated Idempotency-Key', async () => {
    const payload = {
      restaurantId: 'rest-1',
      items: [{ name: 'Biryani', quantity: 1, unitPrice: 250 }],
    };

    mockedRepo.findIdempotencyRecord.mockResolvedValue({
      id: 'idem-1',
      userId: 'cust-1',
      key: 'key-123',
      method: 'POST',
      path: '/api/orders',
      requestHash: hashRequestPayload(payload),
      statusCode: 201,
      responseBody: {
        id: 'order-1',
        status: 'PLACED',
        total: 250,
      },
      lockedAt: new Date(),
      completedAt: new Date(),
      createdAt: new Date(),
    });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-123')
      .send(payload);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      id: 'order-1',
      status: 'PLACED',
      total: 250,
    });
    expect(mockedRepo.runInTransaction).not.toHaveBeenCalled();
  });

  it('rejects Idempotency-Key reused with a different payload', async () => {
    mockedRepo.findIdempotencyRecord.mockResolvedValue({
      id: 'idem-1',
      userId: 'cust-1',
      key: 'key-123',
      method: 'POST',
      path: '/api/orders',
      requestHash: hashRequestPayload({
        restaurantId: 'rest-1',
        items: [{ name: 'Dosa', quantity: 1, unitPrice: 120 }],
      }),
      statusCode: 201,
      responseBody: { id: 'order-1', status: 'PLACED', total: 120 },
      lockedAt: new Date(),
      completedAt: new Date(),
      createdAt: new Date(),
    });

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customerToken}`)
      .set('Idempotency-Key', 'key-123')
      .send({
        restaurantId: 'rest-1',
        items: [{ name: 'Biryani', quantity: 1, unitPrice: 250 }],
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('IDEMPOTENCY_PAYLOAD_MISMATCH');
  });

  it('rejects accepting an unpaid order with 409 PAYMENT_REQUIRED', async () => {
    mockedRepo.runInTransaction.mockImplementation(async (fn) => {
      const fakeTx = {} as never;
      return fn(fakeTx);
    });
    mockedRepo.lockOrderForUpdate.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: null,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.PENDING,
      total: 250,
    });

    const res = await request(app)
      .post('/api/orders/order-1/status')
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'ACCEPTED' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('rejects illegal state transition PLACED -> READY with 409', async () => {
    mockedRepo.runInTransaction.mockImplementation(async (fn) => fn({} as never));
    mockedRepo.lockOrderForUpdate.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: null,
      status: OrderStatus.PLACED,
      paymentStatus: PaymentStatus.SUCCEEDED,
      total: 250,
    });

    const res = await request(app)
      .post('/api/orders/order-1/status')
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('ILLEGAL_ORDER_TRANSITION');
  });

  it('enqueues async dispatch when transitioning ACCEPTED -> READY', async () => {
    const fakeTx = {
      order: {
        update: jest.fn().mockResolvedValue({
          id: 'order-1',
          customerId: 'cust-1',
          restaurantId: 'rest-1',
          riderId: null,
          status: OrderStatus.READY,
          paymentStatus: PaymentStatus.SUCCEEDED,
          total: 250,
          items: [],
          payment: null,
        }),
      },
    };
    mockedRepo.runInTransaction.mockImplementation(async (fn) => fn(fakeTx as never));
    mockedRepo.lockOrderForUpdate.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: null,
      status: OrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.SUCCEEDED,
      total: 250,
    });

    const res = await request(app)
      .post('/api/orders/order-1/status')
      .set('Authorization', `Bearer ${restaurantToken}`)
      .send({ status: 'READY' });

    expect(res.status).toBe(200);
    expect(res.body.status).toBe('READY');
    expect(mockedEnqueue).toHaveBeenCalledWith('order-1', 1, []);
  });
});
