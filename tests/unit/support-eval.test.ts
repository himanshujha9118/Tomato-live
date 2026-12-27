import { DelayCategory, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { prisma } from '../../src/config/database';
import { ridersRepository } from '../../src/modules/riders/riders.repository';

jest.mock('../../src/config/database', () => ({
  prisma: {
    order: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
      count: jest.fn(),
    },
    rider: {
      count: jest.fn(),
    },
    delayClassification: {
      create: jest.fn(),
    },
  },
  checkDatabaseHealth: jest.fn().mockResolvedValue(true),
  disconnectDatabase: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('../../src/config/redis', () => ({
  checkRedisHealth: jest.fn().mockResolvedValue(true),
  getRedis: jest.fn(),
  createRedisClient: jest.fn(),
  getBullMQConnection: jest.fn(),
  disconnectRedis: jest.fn(),
}));

jest.mock('../../src/modules/riders/riders.repository', () => ({
  ridersRepository: {
    getRiderLatestCoordinates: jest.fn(),
  },
}));

describe('Phases 10-12 AI Support, Delay Classification & Docs', () => {
  const app = createApp();
  const mockedPrisma = prisma as unknown as {
    order: { findUnique: jest.Mock; findFirst: jest.Mock; count: jest.Mock };
    rider: { count: jest.Mock };
    delayClassification: { create: jest.Mock };
  };
  const mockedRiderRepo = ridersRepository as jest.Mocked<typeof ridersRepository>;

  const customerToken = signAccessToken({
    userId: 'cust-1',
    email: 'c1@example.com',
    role: Role.CUSTOMER,
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('answers "Where is my order?" using actual database state and explicitly notes unavailable rider location', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      status: OrderStatus.ACCEPTED,
      paymentStatus: PaymentStatus.SUCCEEDED,
      total: 250,
      riderId: null,
      deliveryLatitude: 25.31,
      deliveryLongitude: 82.98,
      placedAt: new Date(),
      acceptedAt: new Date(),
      readyAt: null,
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      cancellationReason: null,
      restaurant: {
        id: 'rest-1',
        name: 'Kashi Kitchen',
        latitude: 25.3176,
        longitude: 82.9739,
        avgPrepMinutes: 15,
        isOpen: true,
      },
      rider: null,
    });

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ orderId: 'order-1', question: 'Where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body.provider).toBe('deterministic-fallback');
    expect(res.body.answer).toContain('ACCEPTED');
    expect(res.body.answer.toLowerCase()).toContain('no rider is currently assigned');
    expect(res.body.toolsUsed).toContain('getOrderStatus');
    expect(res.body.toolsUsed).toContain('getRiderLocation');
  });

  it('classifies delay reason for late READY order with no riders and saves classification', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({
      id: 'order-2',
      customerId: 'cust-1',
      status: OrderStatus.READY,
      paymentStatus: PaymentStatus.SUCCEEDED,
      total: 320,
      riderId: null,
      deliveryLatitude: 25.31,
      deliveryLongitude: 82.98,
      placedAt: new Date(Date.now() - 25 * 60000),
      acceptedAt: new Date(Date.now() - 20 * 60000),
      readyAt: new Date(Date.now() - 10 * 60000),
      pickedUpAt: null,
      deliveredAt: null,
      cancelledAt: null,
      cancellationReason: null,
      restaurant: {
        id: 'rest-1',
        name: 'Kashi Kitchen',
        latitude: 25.3176,
        longitude: 82.9739,
        avgPrepMinutes: 15,
        isOpen: true,
        address: 'Godowlia',
      },
      rider: null,
      offers: [],
    });
    mockedPrisma.order.count.mockResolvedValue(5);
    mockedPrisma.rider.count.mockResolvedValue(0);
    mockedPrisma.delayClassification.create.mockResolvedValue({
      id: 'dc-1',
      orderId: 'order-2',
      category: DelayCategory.RIDER_UNAVAILABLE,
      confidence: 0.92,
      reason: 'Order is ready for pickup, but no eligible online rider is currently available nearby.',
    });
    mockedRiderRepo.getRiderLatestCoordinates.mockResolvedValue(null);

    const res = await request(app)
      .post('/api/support/ask')
      .set('Authorization', `Bearer ${customerToken}`)
      .send({ orderId: 'order-2', question: 'Why is my order late?' });

    expect(res.status).toBe(200);
    expect(res.body.data.delayClassification.category).toBe(DelayCategory.RIDER_UNAVAILABLE);
    expect(mockedPrisma.delayClassification.create).toHaveBeenCalledTimes(1);
  });

  it('serves Swagger OpenAPI JSON at /docs.json and UI at /docs/', async () => {
    const jsonRes = await request(app).get('/docs.json');
    expect(jsonRes.status).toBe(200);
    expect(jsonRes.body.openapi).toBe('3.0.3');
    expect(jsonRes.body.paths['/api/orders']).toBeDefined();
    expect(jsonRes.body.paths['/api/payments/webhook']).toBeDefined();
    expect(jsonRes.body.paths['/api/eval/actors']).toBeDefined();

    const uiRes = await request(app).get('/docs/');
    expect(uiRes.status).toBe(200);
    expect(uiRes.text).toContain('Swagger UI');
  });
});
