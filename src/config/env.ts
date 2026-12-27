import dotenv from 'dotenv';
import { z } from 'zod';

dotenv.config();

const booleanFromString = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === 'boolean') return val;
    return val.toLowerCase() === 'true' || val === '1';
  });

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  JWT_SECRET: z.string().min(8, 'JWT_SECRET must be at least 8 characters'),
  JWT_EXPIRES_IN: z.string().default('1d'),
  WEBHOOK_SECRET: z.string().min(1, 'WEBHOOK_SECRET is required'),
  ENABLE_EVAL_ACTORS: booleanFromString.default(false),
  AI_API_KEY: z.string().optional().default(''),
  AI_MODEL: z.string().optional().default('gpt-4o-mini'),
  AI_BASE_URL: z.string().optional().default('https://api.openai.com/v1'),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().default(5),
  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  RIDER_LOCATION_PING_SECONDS: z.coerce.number().int().positive().default(5),
  AVERAGE_RIDER_SPEED_KMH: z.coerce.number().positive().default(25),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),
  RUN_WORKERS_IN_API: booleanFromString.default(true),
  LOCATION_HISTORY_SAMPLE_SECONDS: z.coerce.number().int().nonnegative().default(30),
  LOCATION_HISTORY_RETENTION_HOURS: z.coerce.number().int().positive().default(24),
});

export type EnvConfig = z.infer<typeof envSchema>;

export function parseEnv(raw: NodeJS.ProcessEnv = process.env): EnvConfig {
  const parsed = envSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid environment configuration: ${details}`);
  }
  return parsed.data;
}

export const env: EnvConfig = parseEnv();
