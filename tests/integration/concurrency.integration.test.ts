import http from 'http';
import { OfferStatus, OrderStatus, PaymentStatus, Role } from '@prisma/client';
import { io as ioClient, Socket } from 'socket.io-client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { computeHmacSha256Hex } from '../../src/common/utils/crypto';
import { disconnectDatabase, prisma } from '../../src/config/database';
import { env } from '../../src/config/env';
import { disconnectRedis, getRedis } from '../../src/config/redis';
import { dispatchService } from '../../src/modules/dispatch/dispatch.service';
import { ridersRepository } from '../../src/modules/riders/riders.repository';
import { attachTrackingSocketServer } from '../../src/modules/tracking/tracking.socket';
import { closeQueues } from '../../src/queues/queues';

describe('Tomato Live Real PostgreSQL + Redis Integration & Concurrency Tests', () => {
  const app = createApp();
  let httpServer: http.Server;
  let socketClose: () => Promise<void>;
  let baseUrl: string;

  beforeAll(async () => {
    httpServer = http.createServer(app);
    const socketSrv = attachTrackingSocketServer(httpServer, { enableRedisPubSub: false });
    socketClose = socketSrv.close;

    await new Promise<void>((resolve) => {
      httpServer.listen(0, () => resolve());
    });
    const addr = httpServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  beforeEach(async () => {
    // Clean operational tables before each integration scenario
    await prisma.delayClassification.deleteMany();
    await prisma.dispatchOffer.deleteMany();
    await prisma.riderLocation.deleteMany();
    await prisma.payment.deleteMany();
    await prisma.orderItem.deleteMany();
    await prisma.order.deleteMany();
    await prisma.idempotencyKey.deleteMany();
    await prisma.webhookEvent.deleteMany();
    await prisma.rider.deleteMany();
    await prisma.restaurant.deleteMany();
    await prisma.user.deleteMany();
    await getRedis().flushdb();
  });

  afterAll(async () => {
    await socketClose();
    await closeQueues();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    await disconnectRedis();
    await disconnectDatabase();
  });

  function signWebhook(body: unknown, ts = Math.floor(Date.now() / 1000)) {
    const raw = JSON.stringify(body);
    const sig = computeHmacSha256Hex(env.WEBHOOK_SECRET, `${ts}.${raw}`);
    return { raw, header: `t=${ts},v1=${sig}` };
  }

  it('prevents duplicate orders under 10 concurrent identical Idempotency-Key requests', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.3176, lng: 82.9739 },
        rider_capacity: 2,
      });

    expect(evalRes.status).toBe(201);
    const customer = evalRes.body.customers[0];
    const restaurant = evalRes.body.restaurants[0];

    const payload = {
      restaurantId: restaurant.id,
      items: [{ name: 'Paneer Tikka', quantity: 2, unitPrice: 125 }],
      deliveryLatitude: 25.32,
      deliveryLongitude: 82.98,
    };

    const responses = await Promise.all(
      Array.from({ length: 10 }, () =>
        request(app)
          .post('/api/orders')
          .set('Authorization', `Bearer ${customer.token}`)
          .set('Idempotency-Key', 'concurrent-order-key-1')
          .send(payload)
      )
    );

    const orderIds = new Set(responses.map((r) => r.body.id));
    expect(responses.every((r) => r.status === 201)).toBe(true);
    expect(orderIds.size).toBe(1);

    const dbCount = await prisma.order.count();
    expect(dbCount).toBe(1);
  });

  it('prevents duplicate offers across concurrent dispatch workers and selects nearest rider', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 1,
        near: { lat: 25.3176, lng: 82.9739 },
        rider_capacity: 1,
      });

    const [nearRider, farRider] = evalRes.body.riders;
    const restaurant = evalRes.body.restaurants[0];
    const customer = evalRes.body.customers[0];

    const restRow = await prisma.restaurant.findUniqueOrThrow({ where: { id: restaurant.id } });

    // Place nearRider 0.1km away and farRider 2km away
    await request(app)
      .post(`/api/riders/${nearRider.id}/location`)
      .set('Authorization', `Bearer ${nearRider.token}`)
      .send({ latitude: restRow.latitude + 0.001, longitude: restRow.longitude });

    await request(app)
      .post(`/api/riders/${farRider.id}/location`)
      .set('Authorization', `Bearer ${farRider.token}`)
      .send({ latitude: restRow.latitude + 0.02, longitude: restRow.longitude });

    const orderRes = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${customer.token}`)
      .set('Idempotency-Key', 'order-dispatch-1')
      .send({ restaurantId: restaurant.id, total: 250 });

    const orderId = orderRes.body.id;

    // Pay via signed webhook
    const webhookBody = {
      id: 'evt_pay_1',
      type: 'payment.succeeded',
      data: { order_id: orderId, amount: 250 },
    };
    const { raw, header } = signWebhook(webhookBody);
    const payRes = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', header)
      .send(raw);
    expect(payRes.status).toBe(200);

    // Move order ACCEPTED -> READY directly in DB to isolate dispatch workers
    await prisma.order.update({
      where: { id: orderId },
      data: { status: OrderStatus.READY, acceptedAt: new Date(), readyAt: new Date() },
    });

    // Two concurrent workers try to dispatch the same order simultaneously
    const outcomes = await Promise.all([
      dispatchService.processDispatchJob({
        orderId,
        attempt: 1,
        excludedRiderIds: [],
        triggeredAt: new Date().toISOString(),
      }),
      dispatchService.processDispatchJob({
        orderId,
        attempt: 1,
        excludedRiderIds: [],
        triggeredAt: new Date().toISOString(),
      }),
    ]);

    const createdCount = outcomes.filter((o) => o.status === 'OFFER_CREATED').length;
    expect(createdCount).toBe(1);

    const pendingOffers = await prisma.dispatchOffer.findMany({
      where: { orderId, status: OfferStatus.PENDING },
    });
    expect(pendingOffers).toHaveLength(1);
    expect(pendingOffers[0].riderId).toBe(nearRider.id);
  });

  it('prevents rider capacity violation under simultaneous offer acceptances and rejects late offers', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 1,
        restaurants: 1,
        customers: 2,
        near: { lat: 25.3176, lng: 82.9739 },
        rider_capacity: 1,
      });

    const rider = evalRes.body.riders[0];
    const restaurant = evalRes.body.restaurants[0];
    const [cust1, cust2] = evalRes.body.customers;

    await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .set('Authorization', `Bearer ${rider.token}`)
      .send({ latitude: 25.3176, longitude: 82.9739 });

    const [ord1, ord2] = await Promise.all([
      prisma.order.create({
        data: {
          customerId: cust1.id,
          restaurantId: restaurant.id,
          status: OrderStatus.READY,
          paymentStatus: PaymentStatus.SUCCEEDED,
          total: 200,
          deliveryLatitude: 25.32,
          deliveryLongitude: 82.98,
          readyAt: new Date(),
        },
      }),
      prisma.order.create({
        data: {
          customerId: cust2.id,
          restaurantId: restaurant.id,
          status: OrderStatus.READY,
          paymentStatus: PaymentStatus.SUCCEEDED,
          total: 220,
          deliveryLatitude: 25.32,
          deliveryLongitude: 82.98,
          readyAt: new Date(),
        },
      }),
    ]);

    const [offer1, offer2] = await Promise.all([
      prisma.dispatchOffer.create({
        data: {
          orderId: ord1.id,
          riderId: rider.id,
          status: OfferStatus.PENDING,
          expiresAt: new Date(Date.now() + 30000),
        },
      }),
      prisma.dispatchOffer.create({
        data: {
          orderId: ord2.id,
          riderId: rider.id,
          status: OfferStatus.PENDING,
          expiresAt: new Date(Date.now() + 30000),
        },
      }),
    ]);

    // Rider with capacity=1 accepts both offers simultaneously
    const [res1, res2] = await Promise.all([
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer1.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
      request(app)
        .post(`/api/riders/${rider.id}/offers/${offer2.id}/accept`)
        .set('Authorization', `Bearer ${rider.token}`),
    ]);

    const statuses = [res1.status, res2.status].sort();
    expect(statuses).toEqual([200, 409]);

    const updatedRider = await prisma.rider.findUniqueOrThrow({ where: { id: rider.id } });
    expect(updatedRider.activeOrders).toBe(1);
    expect(updatedRider.activeOrders).toBeLessThanOrEqual(updatedRider.capacity);

    // Late acceptance test
    const expiredOffer = await prisma.dispatchOffer.create({
      data: {
        orderId: ord2.id,
        riderId: rider.id,
        status: OfferStatus.PENDING,
        expiresAt: new Date(Date.now() - 2000),
      },
    });
    const lateRes = await request(app)
      .post(`/api/riders/${rider.id}/offers/${expiredOffer.id}/accept`)
      .set('Authorization', `Bearer ${rider.token}`);
    expect(lateRes.status).toBe(409);
    expect(lateRes.body.error.code).toBe('OFFER_EXPIRED');
  });

  it('marks stale riders offline after 60s and broadcasts live Socket.IO tracking updates', async () => {
    const evalRes = await request(app)
      .post('/api/eval/actors')
      .send({
        riders: 2,
        restaurants: 1,
        customers: 2,
        near: { lat: 25.3176, lng: 82.9739 },
        rider_capacity: 2,
      });

    const [activeRider, staleRider] = evalRes.body.riders;
    const restaurant = evalRes.body.restaurants[0];
    const [cust1, cust2] = evalRes.body.customers;

    // Make staleRider older than 60s
    await prisma.rider.update({
      where: { id: staleRider.id },
      data: { lastSeenAt: new Date(Date.now() - 90_000) },
    });
    await getRedis().zadd('riders:last_seen_zset', Date.now() - 90_000, staleRider.id);

    const swept = await ridersRepository.markStaleRidersOffline();
    expect(swept).toBeGreaterThanOrEqual(1);
    const staleInDb = await prisma.rider.findUniqueOrThrow({ where: { id: staleRider.id } });
    expect(staleInDb.isOnline).toBe(false);

    // Live Socket.IO tracking test
    const order = await prisma.order.create({
      data: {
        customerId: cust1.id,
        restaurantId: restaurant.id,
        riderId: activeRider.id,
        status: OrderStatus.PICKED_UP,
        paymentStatus: PaymentStatus.SUCCEEDED,
        total: 300,
        deliveryLatitude: 25.325,
        deliveryLongitude: 82.99,
      },
    });

    const unauthorizedClient: Socket = ioClient(baseUrl, {
      auth: { token: cust2.token },
      transports: ['websocket'],
    });

    await new Promise<void>((resolve) => unauthorizedClient.on('connect', () => resolve()));
    const unauthAck = await new Promise<{ ok: boolean; error?: { code: string } }>((resolve) => {
      unauthorizedClient.emit('order:subscribe', { orderId: order.id }, resolve);
    });
    expect(unauthAck.ok).toBe(false);
    expect(unauthAck.error?.code).toBe('TRACKING_ACCESS_DENIED');
    unauthorizedClient.disconnect();

    const authorizedClient: Socket = ioClient(baseUrl, {
      auth: { token: cust1.token },
      transports: ['websocket'],
    });
    await new Promise<void>((resolve) => authorizedClient.on('connect', () => resolve()));
    const subAck = await new Promise<{ ok: boolean }>((resolve) => {
      authorizedClient.emit('order:subscribe', { orderId: order.id }, resolve);
    });
    expect(subAck.ok).toBe(true);

    const locationPromise = new Promise<{ latitude: number; longitude: number; eta: { etaMinutes: number } }>(
      (resolve) => {
        authorizedClient.once('rider:location', resolve);
      }
    );

    await request(app)
      .post(`/api/riders/${activeRider.id}/location`)
      .set('Authorization', `Bearer ${activeRider.token}`)
      .send({ latitude: 25.321, longitude: 82.982 });

    const locEvent = await locationPromise;
    expect(locEvent.latitude).toBe(25.321);
    expect(locEvent.longitude).toBe(82.982);
    expect(locEvent.eta.etaMinutes).toBeGreaterThanOrEqual(1);
    authorizedClient.disconnect();
  });
});
