import { NextFunction, Request, Response } from 'express';
import { restaurantsService } from './restaurants.service';

export class RestaurantsController {
  async list(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurants = await restaurantsService.listRestaurants();
      res.status(200).json({ restaurants });
    } catch (err) {
      next(err);
    }
  }

  async getById(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const restaurant = await restaurantsService.getRestaurantById(req.params.id);
      res.status(200).json(restaurant);
    } catch (err) {
      next(err);
    }
  }
}

export const restaurantsController = new RestaurantsController();
