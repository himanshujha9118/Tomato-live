import { Prisma, Role } from '@prisma/client';
import { prisma } from '../../config/database';

export interface CreateUserActorInput {
  email: string;
  passwordHash: string;
  name: string;
  role: Role;
  restaurant?: {
    name: string;
    address?: string;
    latitude: number;
    longitude: number;
    avgPrepMinutes?: number;
  };
  rider?: {
    capacity?: number;
  };
}

export class UsersRepository {
  async findByEmail(email: string) {
    return prisma.user.findUnique({
      where: { email },
      include: {
        restaurant: { select: { id: true, name: true } },
        rider: { select: { id: true, capacity: true } },
      },
    });
  }

  async findById(id: string) {
    return prisma.user.findUnique({
      where: { id },
      include: {
        restaurant: true,
        rider: true,
      },
    });
  }

  async createUserWithActor(input: CreateUserActorInput, tx?: Prisma.TransactionClient) {
    const db = tx ?? prisma;
    return db.user.create({
      data: {
        email: input.email,
        passwordHash: input.passwordHash,
        name: input.name,
        role: input.role,
        ...(input.role === Role.RESTAURANT && input.restaurant
          ? {
              restaurant: {
                create: {
                  name: input.restaurant.name,
                  address: input.restaurant.address ?? 'Main Street',
                  latitude: input.restaurant.latitude,
                  longitude: input.restaurant.longitude,
                  avgPrepMinutes: input.restaurant.avgPrepMinutes ?? 15,
                },
              },
            }
          : {}),
        ...(input.role === Role.RIDER
          ? {
              rider: {
                create: {
                  capacity: input.rider?.capacity ?? 2,
                },
              },
            }
          : {}),
      },
      include: {
        restaurant: true,
        rider: true,
      },
    });
  }
}

export const usersRepository = new UsersRepository();
