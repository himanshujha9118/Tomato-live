import cors from 'cors';
import express, { Express, Request, Response } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { NotFoundError } from './common/errors/AppError';
import { errorHandler } from './common/middleware/errorHandler';
import { apiRateLimiter } from './common/middleware/rateLimit';
import { checkDatabaseHealth } from './config/database';
import { env } from './config/env';
import { checkRedisHealth } from './config/redis';
import { openApiSpec } from './config/swagger';
import { adminRouter } from './modules/admin/admin.routes';
import { supportRouter } from './modules/ai-support/support.routes';
import { authRouter } from './modules/auth/auth.routes';
import { customersRouter } from './modules/customers/customers.routes';
import { evalRouter } from './modules/eval/eval.routes';
import { ordersRouter } from './modules/orders/orders.routes';
import { paymentsRouter } from './modules/payments/payments.routes';
import { restaurantsRouter } from './modules/restaurants/restaurants.routes';
import { ridersRouter } from './modules/riders/riders.routes';

export function createApp(): Express {
  const app = express();

  app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: false }));
  app.use(cors());
  app.use('/api', apiRateLimiter);

  // Capture exact raw body for HMAC-SHA256 webhook verification before JSON parsing
  app.use(
    express.json({
      limit: '1mb',
      verify: (req, _res, buf) => {
        (req as Request).rawBody = buf;
      },
    })
  );

  app.get('/health', async (_req: Request, res: Response) => {
    const [dbOk, redisOk] = await Promise.all([checkDatabaseHealth(), checkRedisHealth()]);
    const healthy = dbOk && redisOk;
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'degraded',
      postgres: dbOk ? 'up' : 'down',
      redis: redisOk ? 'up' : 'down',
      timestamp: new Date().toISOString(),
    });
  });

  app.get('/docs.json', (_req: Request, res: Response) => {
    res.status(200).json(openApiSpec);
  });
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', authRouter);
  app.use('/api/restaurants', restaurantsRouter);
  app.use('/api/customers', customersRouter);
  app.use('/api/orders', ordersRouter);
  app.use('/api/payments', paymentsRouter);
  app.use('/api/riders', ridersRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/admin', adminRouter);

  if (env.ENABLE_EVAL_ACTORS) {
    app.use('/api/eval', evalRouter);
  }

  app.use((_req, _res, next) => {
    next(new NotFoundError('Route not found', 'ROUTE_NOT_FOUND'));
  });

  app.use(errorHandler);
  return app;
}
