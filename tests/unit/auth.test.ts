import { Role } from '@prisma/client';
import request from 'supertest';
import { createApp } from '../../src/app';
import { signAccessToken } from '../../src/common/middleware/auth';
import { usersRepository } from '../../src/modules/users/users.repository';

jest.mock('../../src/modules/users/users.repository', () => ({
  usersRepository: {
    findByEmail: jest.fn(),
    findById: jest.fn(),
    createUserWithActor: jest.fn(),
  },
}));

describe('Phase 3 Auth & RBAC', () => {
  const app = createApp();
  const mockedRepo = usersRepository as jest.Mocked<typeof usersRepository>;

  it('registers a new customer and returns JWT without passwordHash', async () => {
    mockedRepo.findByEmail.mockResolvedValue(null);
    mockedRepo.createUserWithActor.mockResolvedValue({
      id: 'cust-1',
      email: 'alice@example.com',
      passwordHash: '$2b$10$hashed',
      name: 'Alice',
      role: Role.CUSTOMER,
      createdAt: new Date(),
      updatedAt: new Date(),
      restaurant: null,
      rider: null,
    });

    const res = await request(app).post('/api/auth/register').send({
      email: 'alice@example.com',
      password: 'password123',
      name: 'Alice',
      role: 'CUSTOMER',
    });

    expect(res.status).toBe(201);
    expect(res.body.token).toBeTruthy();
    expect(res.body.user).toEqual({
      id: 'cust-1',
      email: 'alice@example.com',
      name: 'Alice',
      role: 'CUSTOMER',
    });
    expect(res.body.user.passwordHash).toBeUndefined();
  });

  it('rejects invalid credentials with 401 and standard error format', async () => {
    mockedRepo.findByEmail.mockResolvedValue(null);

    const res = await request(app).post('/api/auth/login').send({
      email: 'nobody@example.com',
      password: 'wrong',
    });

    expect(res.status).toBe(401);
    expect(res.body).toEqual({
      success: false,
      error: {
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid email or password',
        details: [],
      },
    });
  });

  it('rejects unauthenticated requests to /api/auth/me with 401', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('enforces role-based authorization on customer routes', async () => {
    const riderToken = signAccessToken({
      userId: 'user-rider-1',
      email: 'rider@example.com',
      role: Role.RIDER,
      riderId: 'rider-1',
    });

    const res = await request(app)
      .get('/api/customers/me/orders')
      .set('Authorization', `Bearer ${riderToken}`);

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('INSUFFICIENT_ROLE');
  });
});
