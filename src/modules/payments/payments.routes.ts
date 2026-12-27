import { Router } from 'express';
import { validateBody } from '../../common/middleware/validate';
import { paymentsController } from './payments.controller';
import { paymentWebhookSchema } from './payments.schema';

export const paymentsRouter = Router();

paymentsRouter.post('/webhook', validateBody(paymentWebhookSchema), (req, res, next) =>
  paymentsController.webhook(req, res, next)
);
