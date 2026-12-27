import { NotFoundError } from '../../common/errors/AppError';
import { restaurantsRepository } from './restaurants.repository';

export class RestaurantsService {
  async listRestaurants() {
    return restaurantsRepository.findAll();
  }

  async getRestaurantById(id: string) {
    const restaurant = await restaurantsRepository.findById(id);
    if (!restaurant) {
      throw new NotFoundError('Restaurant not found', 'RESTAURANT_NOT_FOUND');
    }
    return restaurant;
  }
}

export const restaurantsService = new RestaurantsService();
