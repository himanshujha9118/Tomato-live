import bcrypt from 'bcrypt';
import { ConflictError, NotFoundError, UnauthorizedError } from '../../common/errors/AppError';
import { signAccessToken } from '../../common/middleware/auth';
import { usersRepository } from '../users/users.repository';
import { LoginInput, RegisterInput } from './auth.schema';

const BCRYPT_ROUNDS = 10;

export class AuthService {
  async register(input: RegisterInput) {
    const existing = await usersRepository.findByEmail(input.email.toLowerCase());
    if (existing) {
      throw new ConflictError('An account with this email already exists', 'EMAIL_ALREADY_EXISTS');
    }

    const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);
    const user = await usersRepository.createUserWithActor({
      email: input.email.toLowerCase(),
      passwordHash,
      name: input.name,
      role: input.role,
      restaurant: input.restaurant,
      rider: input.rider,
    });

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      restaurantId: user.restaurant?.id,
      riderId: user.rider?.id,
    });

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(user.restaurant ? { restaurantId: user.restaurant.id } : {}),
        ...(user.rider ? { riderId: user.rider.id, capacity: user.rider.capacity } : {}),
      },
    };
  }

  async login(input: LoginInput) {
    const user = await usersRepository.findByEmail(input.email.toLowerCase());
    if (!user) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const valid = await bcrypt.compare(input.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedError('Invalid email or password', 'INVALID_CREDENTIALS');
    }

    const token = signAccessToken({
      userId: user.id,
      email: user.email,
      role: user.role,
      restaurantId: user.restaurant?.id,
      riderId: user.rider?.id,
    });

    return {
      token,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        ...(user.restaurant ? { restaurantId: user.restaurant.id } : {}),
        ...(user.rider ? { riderId: user.rider.id, capacity: user.rider.capacity } : {}),
      },
    };
  }

  async getProfile(userId: string) {
    const user = await usersRepository.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found', 'USER_NOT_FOUND');
    }
    return {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role,
      restaurant: user.restaurant
        ? {
            id: user.restaurant.id,
            name: user.restaurant.name,
            latitude: user.restaurant.latitude,
            longitude: user.restaurant.longitude,
            isOpen: user.restaurant.isOpen,
          }
        : null,
      rider: user.rider
        ? {
            id: user.rider.id,
            capacity: user.rider.capacity,
            activeOrders: user.rider.activeOrders,
            isOnline: user.rider.isOnline,
          }
        : null,
    };
  }
}

export const authService = new AuthService();
