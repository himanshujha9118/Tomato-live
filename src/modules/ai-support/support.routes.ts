import { Role } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { authenticate, requireRoles } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { aiSupportService, askSupportSchema } from './support.service';

export const supportRouter = Router();

supportRouter.post(
  '/ask',
  authenticate,
  requireRoles(Role.CUSTOMER, Role.ADMIN),
  validateBody(askSupportSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await aiSupportService.ask(req.user!, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
);
