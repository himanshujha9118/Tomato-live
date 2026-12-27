import { NextFunction, Request, Response } from 'express';
import { ridersService } from './riders.service';

export class RidersController {
  async updateLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.updateLocation(req.user!, req.params.id, req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  async getOffers(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.getPendingOffers(req.user!, req.params.id);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  async acceptOffer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.acceptOffer(
        req.user!,
        req.params.id,
        req.params.offerId
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }

  async rejectOffer(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const result = await ridersService.rejectOffer(
        req.user!,
        req.params.id,
        req.params.offerId
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  }
}

export const ridersController = new RidersController();
