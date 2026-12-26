import { describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';

describe('environment validation', () => {
  it('allows WEBHOOK_SECRET=whsec_aiopen_r2_test in production when DB, Redis, and JWT_SECRET are set', () => {
    const parsed = loadEnv({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgresql://postgres:pass@db.example.com:6543/postgres',
      REDIS_URL: 'rediss://default:pass@redis.example.com:6379',
      JWT_SECRET: 'prod_strong_jwt_secret_value',
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
    });

    expect(parsed.WEBHOOK_SECRET).toBe('whsec_aiopen_r2_test');
    expect(parsed.GEMINI_MODEL).toBe('gemini-3.5-flash-lite');
    expect(parsed.DB_POOL_MAX).toBe(10);
    expect(parsed.DISABLE_RATE_LIMIT).toBe(false);
  });

  it('rejects empty DATABASE_URL, empty REDIS_URL, and default JWT_SECRET in production', () => {
    expect(() =>
      loadEnv({
        NODE_ENV: 'production',
        DATABASE_URL: '',
        REDIS_URL: '',
        JWT_SECRET: 'dev_jwt_secret_change_me',
        WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      }),
    ).toThrow(/DATABASE_URL.*REDIS_URL.*JWT_SECRET/s);
  });
});
