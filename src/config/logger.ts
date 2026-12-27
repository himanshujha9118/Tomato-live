import pino from 'pino';
import { env } from './env';

export const logger = pino({
  level: env.NODE_ENV === 'test' ? 'silent' : env.NODE_ENV === 'production' ? 'info' : 'debug',
  redact: {
    paths: [
      'req.headers.authorization',
      'req.headers["x-signature"]',
      'password',
      'passwordHash',
      'token',
      'JWT_SECRET',
      'WEBHOOK_SECRET',
      'AI_API_KEY',
    ],
    censor: '[REDACTED]',
  },
});
