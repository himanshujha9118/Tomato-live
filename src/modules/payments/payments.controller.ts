import { NextFunction, Request, Response } from 'express';
import { paymentsService } from './payments.service';

export class PaymentsController {
  async webhook(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const signatureHeader = req.header('X-Signature') ?? req.header('x-signature');
      const result = await paymentsService.handleWebhook(req.rawBody, signatureHeader, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
}

export const paymentsController = new PaymentsController();
