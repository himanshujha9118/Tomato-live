import { Router } from 'express';
import { authenticate } from '../../common/middleware/auth';
import { authRateLimiter } from '../../common/middleware/rateLimit';
import { validateBody } from '../../common/middleware/validate';
import { authController } from './auth.controller';
import { loginSchema, registerSchema } from './auth.schema';

export const authRouter = Router();

authRouter.post('/register', authRateLimiter, validateBody(registerSchema), (req, res, next) =>
  authController.register(req, res, next)
);

authRouter.post('/login', authRateLimiter, validateBody(loginSchema), (req, res, next) =>
  authController.login(req, res, next)
);

authRouter.get('/me', authenticate, (req, res, next) => authController.me(req, res, next));
