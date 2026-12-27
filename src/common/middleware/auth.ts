import { NextFunction, Request, Response } from 'express';
import { Role } from '@prisma/client';
import jwt from 'jsonwebtoken';
import { env } from '../../config/env';
import { ForbiddenError, UnauthorizedError } from '../errors/AppError';

export interface AuthUserPayload {
  userId: string;
  email: string;
  role: Role;
  restaurantId?: string;
  riderId?: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUserPayload;
      rawBody?: Buffer;
    }
  }
}

export interface JwtClaims {
  sub: string;
  email: string;
  role: Role;
  restaurantId?: string;
  riderId?: string;
}

export function signAccessToken(payload: AuthUserPayload): string {
  const claims: JwtClaims = {
    sub: payload.userId,
    email: payload.email,
    role: payload.role,
    ...(payload.restaurantId ? { restaurantId: payload.restaurantId } : {}),
    ...(payload.riderId ? { riderId: payload.riderId } : {}),
  };

  return jwt.sign(claims, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as jwt.SignOptions['expiresIn'],
  });
}

export function verifyAccessToken(token: string): AuthUserPayload {
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET) as JwtClaims;
    if (!decoded || !decoded.sub || !decoded.role) {
      throw new UnauthorizedError('Invalid authentication token', 'INVALID_TOKEN');
    }
    return {
      userId: decoded.sub,
      email: decoded.email,
      role: decoded.role,
      restaurantId: decoded.restaurantId,
      riderId: decoded.riderId,
    };
  } catch (err) {
    if (err instanceof UnauthorizedError) throw err;
    throw new UnauthorizedError('Invalid or expired authentication token', 'INVALID_TOKEN');
  }
}

export function authenticate(req: Request, _res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new UnauthorizedError('Missing or malformed Authorization header', 'MISSING_TOKEN'));
    return;
  }

  const token = header.slice('Bearer '.length).trim();
  if (!token) {
    next(new UnauthorizedError('Empty bearer token', 'MISSING_TOKEN'));
    return;
  }

  try {
    req.user = verifyAccessToken(token);
    next();
  } catch (err) {
    next(err);
  }
}

export function requireRoles(...allowedRoles: Role[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      next(new UnauthorizedError('Authentication required'));
      return;
    }
    if (!allowedRoles.includes(req.user.role)) {
      next(
        new ForbiddenError(
          `Role ${req.user.role} is not authorized for this operation`,
          'INSUFFICIENT_ROLE'
        )
      );
      return;
    }
    next();
  };
}
