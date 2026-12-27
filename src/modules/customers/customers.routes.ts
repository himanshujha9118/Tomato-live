import { Role } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, requireRoles } from '../../common/middleware/auth';
import { prisma } from '../../config/database';

export const customersRouter = Router();

customersRouter.get(
  '/me/orders',
  authenticate,
  requireRoles(Role.CUSTOMER, Role.ADMIN),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const orders = await prisma.order.findMany({
        where: { customerId: req.user!.userId },
        orderBy: { createdAt: 'desc' },
        take: 50,
        include: { items: true, payment: true },
      });
      res.status(200).json({ orders });
    } catch (err) {
      next(err);
    }
  }
);
