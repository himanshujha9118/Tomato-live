import { OfferStatus, OrderStatus, Role } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, requireRoles } from '../../common/middleware/auth';
import { prisma } from '../../config/database';
import { env } from '../../config/env';

export const adminRouter = Router();

adminRouter.use(authenticate, requireRoles(Role.ADMIN));

adminRouter.get('/metrics', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const onlineCutoff = new Date(Date.now() - env.RIDER_OFFLINE_SECONDS * 1000);

    const [
      ordersByStatus,
      offersByStatus,
      delayBreakdown,
      onlineRiders,
      totalRiders,
      assignedOrdersCount,
    ] = await Promise.all([
      prisma.order.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      prisma.dispatchOffer.groupBy({
        by: ['status'],
        _count: { _all: true },
      }),
      prisma.delayClassification.groupBy({
        by: ['category'],
        _count: { _all: true },
      }),
      prisma.rider.count({
        where: { isOnline: true, lastSeenAt: { gte: onlineCutoff } },
      }),
      prisma.rider.count(),
      prisma.order.count({
        where: { riderId: { not: null } },
      }),
    ]);

    const acceptedOffers = await prisma.dispatchOffer.findMany({
      where: { status: OfferStatus.ACCEPTED, acceptedAt: { not: null } },
      select: {
        acceptedAt: true,
        order: { select: { readyAt: true } },
      },
      take: 500,
      orderBy: { acceptedAt: 'desc' },
    });

    const latenciesMs = acceptedOffers
      .filter((o) => o.acceptedAt && o.order.readyAt)
      .map((o) => Math.max(0, o.acceptedAt!.getTime() - o.order.readyAt!.getTime()));

    const avgDispatchLatencyMs =
      latenciesMs.length > 0
        ? Math.round(latenciesMs.reduce((a, b) => a + b, 0) / latenciesMs.length)
        : 0;

    res.status(200).json({
      ordersByStatus,
      offersByStatus,
      delayBreakdown,
      riders: {
        online: onlineRiders,
        total: totalRiders,
      },
      dispatch: {
        assignedOrdersCount,
        avgDispatchLatencyMs,
        sampledAcceptedOffers: latenciesMs.length,
      },
      surgeRatio:
        onlineRiders > 0
          ? Number(
              (
                (ordersByStatus.find((s) => s.status === OrderStatus.READY)?._count._all ?? 0) /
                onlineRiders
              ).toFixed(2)
            )
          : null,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/delays', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const delays = await prisma.delayClassification.findMany({
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        order: {
          select: { id: true, status: true, restaurantId: true, riderId: true },
        },
      },
    });
    res.status(200).json({ delays });
  } catch (err) {
    next(err);
  }
});
