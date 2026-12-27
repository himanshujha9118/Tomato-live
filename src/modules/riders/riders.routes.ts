import { Role } from '@prisma/client';
import { Router } from 'express';
import { authenticate, requireRoles } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { ridersController } from './riders.controller';
import { updateLocationSchema } from './riders.schema';

export const ridersRouter = Router();

ridersRouter.post(
  '/:id/location',
  authenticate,
  requireRoles(Role.RIDER, Role.ADMIN),
  validateBody(updateLocationSchema),
  (req, res, next) => ridersController.updateLocation(req, res, next)
);

ridersRouter.get(
  '/:id/offers',
  authenticate,
  requireRoles(Role.RIDER, Role.ADMIN),
  (req, res, next) => ridersController.getOffers(req, res, next)
);

ridersRouter.post(
  '/:id/offers/:offerId/accept',
  authenticate,
  requireRoles(Role.RIDER, Role.ADMIN),
  (req, res, next) => ridersController.acceptOffer(req, res, next)
);

ridersRouter.post(
  '/:id/offers/:offerId/reject',
  authenticate,
  requireRoles(Role.RIDER, Role.ADMIN),
  (req, res, next) => ridersController.rejectOffer(req, res, next)
);
