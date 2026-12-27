import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { prisma } from '../../src/config/database';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { ridersRepository } from '../../src/modules/riders/riders.repository';
import { enqueueOfferExpiry, enqueueOrderDispatch } from '../../src/queues/queues';

jest.mock('../../src/config/database', () => ({
  prisma: {
    user: { create: jest.fn() },
    order: {
      findUnique: jest.fn(),
      groupBy: jest.fn(),
      count: jest.fn(),
    },
    rider: {
      count: jest.fn(),
      findMany: jest.fn(),
    },
    dispatchOffer: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
      findFirst: jest.fn(),
      updateMany: jest.fn(),
      create: jest.fn(),
    },
    delayClassification: {
      groupBy: jest.fn(),
      findMany: jest.fn(),
    },
    $transaction: jest.fn(),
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
    recordLocationInRedis: jest.fn().mockResolvedValue(undefined),
    findNearbyOnlineRiders: jest.fn(),
  },
}));

jest.mock('../../src/queues/queues', () => ({
  enqueueOrderDispatch: jest.fn().mockResolvedValue(undefined),
  enqueueOfferExpiry: jest.fn().mockResolvedValue(undefined),
}));

describe('Phase 11 Eval Actors, Dispatch Worker & Admin Metrics', () => {
  const app = createApp();
  const mockedPrisma = prisma as unknown as {
    user: { create: jest.Mock };
    order: { findUnique: jest.Mock; groupBy: jest.Mock; count: jest.Mock };
    rider: { count: jest.Mock };
    dispatchOffer: { groupBy: jest.Mock; findMany: jest.Mock };
    delayClassification: { groupBy: jest.Mock };
    $transaction: jest.Mock;
  };
  const mockedRiderRepo = ridersRepository as jest.Mocked<typeof ridersRepository>;
  const mockedEnqueueExpiry = enqueueOfferExpiry as jest.Mock;
  const mockedEnqueueDispatch = enqueueOrderDispatch as jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('provisions riders, restaurants, and customers via POST /api/eval/actors without returning passwords', async () => {
    let seq = 0;
    mockedPrisma.user.create.mockImplementation(async ({ data }: { data: { role: Role } }) => {
      seq += 1;
      return {
        id: `user-${seq}`,
        email: `eval-${seq}@tomato.local`,
        role: data.role,
        restaurant: data.role === Role.RESTAURANT ? { id: `rest-${seq}` } : null,
        rider: data.role === Role.RIDER ? { id: `rider-${seq}`, capacity: 3 } : null,
      };
    });

    const res = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 25.3176, lng: 82.9739 },
        rider_capacity: 3,
      });

    expect(res.status).toBe(201);
    expect(res.body.riders).toHaveLength(2);
    expect(res.body.restaurants).toHaveLength(1);
    expect(res.body.customers).toHaveLength(2);
    expect(res.body.riders[0]).toMatchObject({
      id: expect.any(String),
      token: expect.any(String),
      capacity: 3,
    });
    expect(res.body.riders[0].password).toBeUndefined();
    expect(res.body.riders[0].passwordHash).toBeUndefined();
    expect(mockedRiderRepo.recordLocationInRedis).toHaveBeenCalledTimes(2);
  });

  it('selects nearest eligible rider in dispatch worker and schedules 30s offer expiry', async () => {
    mockedPrisma.order.findUnique.mockResolvedValue({
      id: 'order-10',
      restaurant: { latitude: 25.3176, longitude: 82.9739 },
    });
    mockedRiderRepo.findNearbyOnlineRiders.mockResolvedValue([
      { riderId: 'rider-near', distanceKm: 0.4, latitude: 25.318, longitude: 82.974 },
      { riderId: 'rider-far', distanceKm: 2.1, latitude: 25.33, longitude: 82.99 },
    ]);

    const fakeTx = {
      $queryRaw: jest.fn().mockResolvedValue([
        {
          id: 'order-10',
          status: OrderStatus.READY,
          paymentStatus: PaymentStatus.SUCCEEDED,
          riderId: null,
        },
      ]),
      dispatchOffer: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'offer-10', orderId: 'order-10', riderId: 'rider-near' }),
      },
      rider: {
        findMany: jest.fn().mockResolvedValue([
          { id: 'rider-far', capacity: 2, activeOrders: 0 },
          { id: 'rider-near', capacity: 2, activeOrders: 0 },
        ]),
      },
    };
    mockedPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(fakeTx)
    );

    const outcome = await dispatchService.processDispatchJob({
      orderId: 'order-10',
      attempt: 1,
      excludedRiderIds: [],
      triggeredAt: new Date().toISOString(),
    });

    expect(outcome.status).toBe('OFFER_CREATED');
    expect(outcome.riderId).toBe('rider-near');
    expect(mockedEnqueueExpiry).toHaveBeenCalledWith(
      expect.objectContaining({ offerId: 'offer-10', orderId: 'order-10', riderId: 'rider-near' })
    );
  });

  it('expires unaccepted offer and re-dispatches excluding timed-out rider', async () => {
    const fakeTx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'offer-10',
            orderId: 'order-10',
            riderId: 'rider-1',
            status: OfferStatus.PENDING,
            expiresAt: new Date(Date.now() - 1000),
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'order-10',
            status: OrderStatus.READY,
            paymentStatus: PaymentStatus.SUCCEEDED,
            riderId: null,
          },
        ]),
      dispatchOffer: { update: jest.fn().mockResolvedValue({}) },
    };
    mockedPrisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn(fakeTx)
    );

    const result = await dispatchService.processOfferExpiryJob({
      offerId: 'offer-10',
      orderId: 'order-10',
      riderId: 'rider-1',
      attempt: 1,
      excludedRiderIds: [],
    });

    expect(result).toEqual({ expired: true, redispatched: true });
    expect(mockedEnqueueDispatch).toHaveBeenCalledWith('order-10', 2, ['rider-1']);
  });

  it('restricts /api/admin/metrics to ADMIN role and returns metrics', async () => {
    const customerToken = signAccessToken({
      userId: 'cust-1',
      email: 'c@example.com',
      role: Role.CUSTOMER,
    });
    const adminToken = signAccessToken({
      userId: 'admin-1',
      email: 'a@example.com',
      role: Role.ADMIN,
    });

    const forbidden = await request(app)
      .get('/api/admin/metrics')
      .set('Authorization', `Bearer ${customerToken}`);
    expect(forbidden.status).toBe(403);

    mockedPrisma.order.groupBy.mockResolvedValue([{ status: OrderStatus.READY, _count: { _all: 4 } }]);
    mockedPrisma.dispatchOffer.groupBy.mockResolvedValue([]);
    mockedPrisma.delayClassification.groupBy.mockResolvedValue([]);
    mockedPrisma.rider.count.mockResolvedValue(2);
    mockedPrisma.order.count.mockResolvedValue(10);
    mockedPrisma.dispatchOffer.findMany.mockResolvedValue([]);

    const ok = await request(app)
      .get('/api/admin/metrics')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(ok.status).toBe(200);
    expect(ok.body.surgeRatio).toBe(2);
  });
});
