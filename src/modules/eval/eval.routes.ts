import crypto from 'crypto';
import { Role } from '@prisma/client';
import bcrypt from 'bcrypt';
import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { signAccessToken } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { prisma } from '../../config/database';
import { ridersRepository } from '../riders/riders.repository';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(10),
  restaurants: z.number().int().min(0).max(200).default(2),
  customers: z.number().int().min(0).max(500).default(5),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

function jitterCoord(base: number, maxDeltaDeg = 0.01): number {
  return Number((base + (Math.random() - 0.5) * 2 * maxDeltaDeg).toFixed(6));
}

export const evalRouter = Router();

evalRouter.post(
  '/actors',
  validateBody(evalActorsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body as z.infer<typeof evalActorsSchema>;
      const batchId = crypto.randomBytes(4).toString('hex');
      const passwordHash = await bcrypt.hash(crypto.randomUUID(), 6);
      const now = new Date();

      const riders: Array<{ id: string; token: string; capacity: number }> = [];
      const restaurants: Array<{ id: string; token: string }> = [];
      const customers: Array<{ id: string; token: string }> = [];

      for (let i = 0; i < body.restaurants; i += 1) {
        const lat = jitterCoord(body.near.lat, 0.008);
        const lng = jitterCoord(body.near.lng, 0.008);
        const email = `eval-rest-${batchId}-${i}@tomato.local`;
        const user = await prisma.user.create({
          data: {
            email,
            passwordHash,
            name: `Eval Restaurant ${i + 1}`,
            role: Role.RESTAURANT,
            restaurant: {
              create: {
                name: `Eval Kitchen ${batchId}-${i + 1}`,
                address: 'Eval Street',
                latitude: lat,
                longitude: lng,
                isOpen: true,
              },
            },
          },
          include: { restaurant: true },
        });

        const token = signAccessToken({
          userId: user.id,
          email: user.email,
          role: Role.RESTAURANT,
          restaurantId: user.restaurant!.id,
        });
        restaurants.push({ id: user.restaurant!.id, token });
      }

      for (let i = 0; i < body.riders; i += 1) {
        const lat = jitterCoord(body.near.lat, 0.012);
        const lng = jitterCoord(body.near.lng, 0.012);
        const email = `eval-rider-${batchId}-${i}@tomato.local`;
        const user = await prisma.user.create({
          data: {
            email,
            passwordHash,
            name: `Eval Rider ${i + 1}`,
            role: Role.RIDER,
            rider: {
              create: {
                capacity: body.rider_capacity,
                activeOrders: 0,
                isOnline: true,
                lastSeenAt: now,
                currentLatitude: lat,
                currentLongitude: lng,
              },
            },
          },
          include: { rider: true },
        });

        const riderId = user.rider!.id;
        await ridersRepository.recordLocationInRedis(riderId, lat, lng, now);

        const token = signAccessToken({
          userId: user.id,
          email: user.email,
          role: Role.RIDER,
          riderId,
        });
        riders.push({ id: riderId, token, capacity: body.rider_capacity });
      }

      for (let i = 0; i < body.customers; i += 1) {
        const email = `eval-cust-${batchId}-${i}@tomato.local`;
        const user = await prisma.user.create({
          data: {
            email,
            passwordHash,
            name: `Eval Customer ${i + 1}`,
            role: Role.CUSTOMER,
          },
        });

        const token = signAccessToken({
          userId: user.id,
          email: user.email,
          role: Role.CUSTOMER,
        });
        customers.push({ id: user.id, token });
      }

      res.status(201).json({ riders, restaurants, customers });
    } catch (err) {
      next(err);
    }
  }
);
