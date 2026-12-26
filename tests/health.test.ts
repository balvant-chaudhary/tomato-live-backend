import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';

const { mockCheckDatabaseHealth, mockCheckRedisHealth } = vi.hoisted(() => ({
  mockCheckDatabaseHealth: vi.fn<() => Promise<'ok' | 'unconfigured' | 'error'>>(),
  mockCheckRedisHealth: vi.fn<() => Promise<'ok' | 'unconfigured' | 'error'>>(),
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    checkDatabaseHealth: mockCheckDatabaseHealth,
  };
});

vi.mock('../src/redis/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis/client.js')>();
  return {
    ...actual,
    checkRedisHealth: mockCheckRedisHealth,
  };
});

import { createApp } from '../src/app.js';

describe('GET / and GET /health', () => {
  it('returns landing metadata on GET /', async () => {
    const app = createApp();
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      service: 'tomato-live-backend',
      status: 'ok',
      docs: '/docs',
      health: '/health',
    });
  });

  it('returns ok status and dependency checks', async () => {
    mockCheckDatabaseHealth.mockResolvedValueOnce('ok');
    mockCheckRedisHealth.mockResolvedValueOnce('ok');

    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'ok',
      service: 'tomato-live-backend',
      checks: {
        database: 'ok',
        redis: 'ok',
      },
    });
    expect(typeof res.body.timestamp).toBe('string');
  });

  it('returns 503 degraded when a configured dependency errors', async () => {
    mockCheckDatabaseHealth.mockResolvedValueOnce('error');
    mockCheckRedisHealth.mockResolvedValueOnce('ok');

    const app = createApp();
    const res = await request(app).get('/health');

    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      status: 'degraded',
      checks: {
        database: 'error',
        redis: 'ok',
      },
    });
  });

  it('returns unified error shape for unknown routes', async () => {
    const app = createApp();
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: 'Route GET /does-not-exist not found',
      },
    });
  });
});
