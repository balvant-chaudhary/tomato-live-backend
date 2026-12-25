import 'dotenv/config';
import { z } from 'zod';

const booleanString = z.preprocess((value) => {
  if (value === undefined) return false;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    if (normalized === 'true' || normalized === '1') return true;
    if (normalized === 'false' || normalized === '0' || normalized === '') return false;
  }
  return value;
}, z.boolean());

const envSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().min(1).max(65_535).default(4000),
    DB_POOL_MAX: z.coerce.number().int().min(1).max(50).default(10),
    DATABASE_URL: z
      .string()
      .trim()
      .default('')
      .refine(
        (value) => value === '' || /^postgres(ql)?:\/\//i.test(value),
        'DATABASE_URL must be empty or start with postgres:// / postgresql://',
      ),
    REDIS_URL: z
      .string()
      .trim()
      .default('')
      .refine(
        (value) => value === '' || /^rediss?:\/\//i.test(value),
        'REDIS_URL must be empty or start with redis:// / rediss://',
      ),
    JWT_SECRET: z.string().min(1).default('dev_jwt_secret_change_me'),
    WEBHOOK_SECRET: z.string().min(1).default('whsec_aiopen_r2_test'),
    ENABLE_EVAL_HOOKS: booleanString,
    DISABLE_RATE_LIMIT: booleanString,
    GEMINI_API_KEY: z.string().trim().default(''),
    GEMINI_MODEL: z.string().trim().default('gemini-3.5-flash-lite'),
  })
  .superRefine((data, ctx) => {
    if (data.NODE_ENV === 'production') {
      if (!data.DATABASE_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['DATABASE_URL'],
          message: 'DATABASE_URL is required in production',
        });
      }
      if (!data.REDIS_URL) {
        ctx.addIssue({
          code: 'custom',
          path: ['REDIS_URL'],
          message: 'REDIS_URL is required in production',
        });
      }
      if (data.JWT_SECRET === 'dev_jwt_secret_change_me') {
        ctx.addIssue({
          code: 'custom',
          path: ['JWT_SECRET'],
          message: 'JWT_SECRET must be changed in production',
        });
      }
      if (data.WEBHOOK_SECRET === 'whsec_aiopen_r2_test') {
        ctx.addIssue({
          code: 'custom',
          path: ['WEBHOOK_SECRET'],
          message: 'WEBHOOK_SECRET must be changed in production',
        });
      }
    }
  });

export type Env = z.infer<typeof envSchema>;

export function loadEnv(rawEnv: NodeJS.ProcessEnv = process.env): Env {
  const parsed = envSchema.safeParse(rawEnv);
  if (!parsed.success) {
    const formatted = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('\n');
    throw new Error(`Invalid environment configuration:\n${formatted}`);
  }
  return parsed.data;
}

export const env: Env = loadEnv();
