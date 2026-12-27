import { Router } from 'express';
import { restaurantsController } from './restaurants.controller';

export const restaurantsRouter = Router();

restaurantsRouter.get('/', (req, res, next) => restaurantsController.list(req, res, next));
restaurantsRouter.get('/:id', (req, res, next) => restaurantsController.getById(req, res, next));
