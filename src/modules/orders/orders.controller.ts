import { NextFunction, Request, Response } from 'express';
import { ordersService } from './orders.service';

export class OrdersController {
  async create(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const idempotencyKey = req.header('Idempotency-Key') ?? req.header('idempotency-key');
      const result = await ordersService.createOrder(req.user!, idempotencyKey, req.body);
      res.status(result.statusCode).json(result.body);
    } catch (err) {
      next(err);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const order = await ordersService.getOrderById(req.user!, req.params.id);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  }

  async updateStatus(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const order = await ordersService.updateOrderStatus(req.user!, req.params.id, req.body);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  }
}

export const ordersController = new OrdersController();
