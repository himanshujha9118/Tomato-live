import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { ordersRepository } from '../../src/modules/orders/orders.repository';
import { ridersRepository } from '../../src/modules/riders/riders.repository';
import { etaService } from '../../src/modules/tracking/eta.service';

jest.mock('../../src/modules/riders/riders.repository', () => ({
  ridersRepository: {
    findRiderById: jest.fn(),
    recordLocationInRedis: jest.fn().mockResolvedValue(undefined),
    syncRiderLocationToPostgresIfNeeded: jest.fn().mockResolvedValue(undefined),
    getRiderLatestCoordinates: jest.fn(),
    findNearbyOnlineRiders: jest.fn(),
    markStaleRidersOffline: jest.fn(),
    findActiveAssignedOrdersForRider: jest.fn().mockResolvedValue([]),
    findPendingOffersForRider: jest.fn(),
    runInTransaction: jest.fn(),
  },
}));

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
  enqueueOfferExpiry: jest.fn().mockResolvedValue(undefined),
}));

describe('Phases 6-9 Rider Location, Offers, Atomic Accept & Tracking', () => {
  const app = createApp();
  const mockedRiderRepo = ridersRepository as jest.Mocked<typeof ridersRepository>;
  const mockedOrderRepo = ordersRepository as jest.Mocked<typeof ordersRepository>;

  const rider1Token = signAccessToken({
    userId: 'u-rider-1',
    email: 'r1@example.com',
    role: Role.RIDER,
    riderId: 'rider-1',
  });

  const customer1Token = signAccessToken({
    userId: 'cust-1',
    email: 'c1@example.com',
    role: Role.CUSTOMER,
  });

  const customer2Token = signAccessToken({
    userId: 'cust-2',
    email: 'c2@example.com',
    role: Role.CUSTOMER,
  });

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('rejects out-of-range GPS coordinates on POST /api/riders/:id/location', async () => {
    const res = await request(app)
      .post('/api/riders/rider-1/location')
      .set('Authorization', `Bearer ${rider1Token}`)
      .send({ latitude: 95, longitude: 82.97 });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('enforces rider ownership on location updates and offers', async () => {
    const res = await request(app)
      .get('/api/riders/rider-other/offers')
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('RIDER_OWNERSHIP_REQUIRED');
  });

  it('returns exact offer contract { offers: [{ offer_id, order_id }] }', async () => {
    mockedRiderRepo.findRiderById.mockResolvedValue({
      id: 'rider-1',
      userId: 'u-rider-1',
      capacity: 2,
      activeOrders: 0,
      isOnline: true,
      lastSeenAt: new Date(),
      currentLatitude: 25.31,
      currentLongitude: 82.97,
      createdAt: new Date(),
      updatedAt: new Date(),
      user: { id: 'u-rider-1', name: 'R1', email: 'r1@example.com' },
    });
    mockedRiderRepo.findPendingOffersForRider.mockResolvedValue([
      { id: 'offer-1', orderId: 'order-1', expiresAt: new Date(Date.now() + 20000) },
    ]);

    const res = await request(app)
      .get('/api/riders/rider-1/offers')
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      offers: [{ offer_id: 'offer-1', order_id: 'order-1' }],
    });
  });

  it('rejects late offer acceptance past expiresAt with 409 OFFER_EXPIRED', async () => {
    const fakeTx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'offer-1',
            orderId: 'order-1',
            riderId: 'rider-1',
            status: OfferStatus.PENDING,
            expiresAt: new Date(Date.now() - 5000),
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'order-1',
            status: OrderStatus.READY,
            paymentStatus: PaymentStatus.SUCCEEDED,
            riderId: null,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'rider-1',
            capacity: 2,
            activeOrders: 0,
            isOnline: true,
            lastSeenAt: new Date(),
          },
        ]),
      dispatchOffer: { update: jest.fn().mockResolvedValue({}) },
    };

    mockedRiderRepo.runInTransaction.mockImplementation(async (fn) => fn(fakeTx as never));

    const res = await request(app)
      .post('/api/riders/rider-1/offers/offer-1/accept')
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    expect(fakeTx.dispatchOffer.update).toHaveBeenCalled();
  });

  it('rejects acceptance when rider is at capacity with 409 RIDER_CAPACITY_EXCEEDED', async () => {
    const fakeTx = {
      $queryRaw: jest
        .fn()
        .mockResolvedValueOnce([
          {
            id: 'offer-1',
            orderId: 'order-1',
            riderId: 'rider-1',
            status: OfferStatus.PENDING,
            expiresAt: new Date(Date.now() + 20000),
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'order-1',
            status: OrderStatus.READY,
            paymentStatus: PaymentStatus.SUCCEEDED,
            riderId: null,
          },
        ])
        .mockResolvedValueOnce([
          {
            id: 'rider-1',
            capacity: 2,
            activeOrders: 2,
            isOnline: true,
            lastSeenAt: new Date(),
          },
        ]),
    };

    mockedRiderRepo.runInTransaction.mockImplementation(async (fn) => fn(fakeTx as never));

    const res = await request(app)
      .post('/api/riders/rider-1/offers/offer-1/accept')
      .set('Authorization', `Bearer ${rider1Token}`);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('RIDER_CAPACITY_EXCEEDED');
  });

  it('enforces tracking ownership on GET /api/orders/:id/track and computes ETA', async () => {
    mockedOrderRepo.findOrderById.mockResolvedValue({
      id: 'order-1',
      customerId: 'cust-1',
      restaurantId: 'rest-1',
      riderId: 'rider-1',
      status: OrderStatus.PICKED_UP,
      paymentStatus: PaymentStatus.SUCCEEDED,
      total: 250,
      deliveryAddress: 'Dashashwamedh',
      deliveryLatitude: 25.3069,
      deliveryLongitude: 83.0104,
      placedAt: new Date(),
      acceptedAt: new Date(),
      readyAt: new Date(),
      pickedUpAt: new Date(),
      deliveredAt: null,
      cancelledAt: null,
      cancellationReason: null,
      version: 1,
      createdAt: new Date(),
      updatedAt: new Date(),
      items: [],
      payment: null,
      restaurant: {
        id: 'rest-1',
        name: 'Kashi Spice',
        address: 'Godowlia',
        latitude: 25.3176,
        longitude: 82.9739,
        avgPrepMinutes: 15,
        isOpen: true,
      },
      rider: null,
    });
    mockedRiderRepo.getRiderLatestCoordinates.mockResolvedValue({
      latitude: 25.312,
      longitude: 82.99,
      updatedAt: new Date().toISOString(),
    });

    const forbiddenRes = await request(app)
      .get('/api/orders/order-1/track')
      .set('Authorization', `Bearer ${customer2Token}`);
    expect(forbiddenRes.status).toBe(403);

    const okRes = await request(app)
      .get('/api/orders/order-1/track')
      .set('Authorization', `Bearer ${customer1Token}`);
    expect(okRes.status).toBe(200);
    expect(okRes.body.eta.leg).toBe('TO_CUSTOMER');
    expect(okRes.body.eta.etaMinutes).toBeGreaterThanOrEqual(1);

    const etaPrePickup = etaService.calculateOrderEta({
      orderStatus: OrderStatus.READY,
      riderLat: 25.315,
      riderLng: 82.97,
      restaurantLat: 25.3176,
      restaurantLng: 82.9739,
      deliveryLat: 25.3069,
      deliveryLng: 83.0104,
    });
    expect(etaPrePickup.leg).toBe('TO_RESTAURANT_AND_CUSTOMER');
  });
});
