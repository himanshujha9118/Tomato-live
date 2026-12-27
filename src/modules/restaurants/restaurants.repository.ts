import { prisma } from '../../config/database';

export class RestaurantsRepository {
  async findAll() {
    return prisma.restaurant.findMany({
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        address: true,
        latitude: true,
        longitude: true,
        isOpen: true,
        avgPrepMinutes: true,
      },
    });
  }

  async findById(id: string) {
    return prisma.restaurant.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        name: true,
        address: true,
        latitude: true,
        longitude: true,
        isOpen: true,
        avgPrepMinutes: true,
      },
    });
  }
}

export const restaurantsRepository = new RestaurantsRepository();
