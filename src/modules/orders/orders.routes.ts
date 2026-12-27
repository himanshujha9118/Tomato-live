import { Role } from '@prisma/client';
import { Router } from 'express';
import { authenticate, requireRoles } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { trackingController } from '../tracking/tracking.controller';
import { ordersController } from './orders.controller';
import { createOrderSchema, updateOrderStatusSchema } from './orders.schema';

export const ordersRouter = Router();

ordersRouter.post(
  '/',
  authenticate,
  requireRoles(Role.CUSTOMER, Role.ADMIN),
  validateBody(createOrderSchema),
  (req, res, next) => ordersController.create(req, res, next)
);

ordersRouter.get('/:id', authenticate, (req, res, next) =>
  ordersController.getById(req, res, next)
);

ordersRouter.get('/:id/track', authenticate, (req, res, next) =>
  trackingController.trackOrder(req, res, next)
);

ordersRouter.post(
  '/:id/status',
  authenticate,
  validateBody(updateOrderStatusSchema),
  (req, res, next) => ordersController.updateStatus(req, res, next)
);
