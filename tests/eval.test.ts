import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockClientQuery,
  mockPipelineGeoAdd,
  mockPipelineSet,
  mockPipelineHset,
  mockPipelineExpire,
  mockPipelineExec,
  mockConnect,
  mockEnv,
} = vi.hoisted(() => ({
  mockClientQuery: vi.fn(),
  mockPipelineGeoAdd: vi.fn(),
  mockPipelineSet: vi.fn(),
  mockPipelineHset: vi.fn(),
  mockPipelineExpire: vi.fn(),
  mockPipelineExec: vi.fn(),
  mockConnect: vi.fn(),
  mockEnv: {
    NODE_ENV: 'test' as const,
    PORT: 4000,
    DATABASE_URL: '',
    REDIS_URL: '',
    JWT_SECRET: 'test_jwt_secret',
    WEBHOOK_SECRET: 'test_webhook_secret',
    ENABLE_EVAL_HOOKS: true,
    GEMINI_API_KEY: '',
  },
}));

vi.mock('../src/config/env.js', () => ({
  env: mockEnv,
  loadEnv: () => mockEnv,
}));

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    withTransaction: async <T>(fn: (client: { query: typeof mockClientQuery }) => Promise<T>): Promise<T> =>
      fn({ query: mockClientQuery }),
  };
});

vi.mock('../src/redis/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis/client.js')>();
  return {
    ...actual,
    getRedisClient: () => ({
      status: 'wait',
      connect: mockConnect,
      pipeline: () => ({
        geoadd: mockPipelineGeoAdd,
        set: mockPipelineSet,
        hset: mockPipelineHset,
        expire: mockPipelineExpire,
        exec: mockPipelineExec,
      }),
    }),
  };
});

import { createApp } from '../src/app.js';

describe('POST /api/eval/actors', () => {
  beforeEach(() => {
    mockEnv.ENABLE_EVAL_HOOKS = true;
    mockEnv.REDIS_URL = '';
    mockClientQuery.mockReset();
    mockPipelineGeoAdd.mockReset();
    mockPipelineSet.mockReset();
    mockPipelineHset.mockReset();
    mockPipelineExpire.mockReset();
    mockPipelineExec.mockReset();
    mockConnect.mockReset();
    mockClientQuery.mockResolvedValue({ rows: [] });
    mockPipelineExec.mockResolvedValue([]);
    mockConnect.mockResolvedValue(undefined);
  });

  it('returns 403 EVAL_HOOKS_DISABLED when ENABLE_EVAL_HOOKS is false', async () => {
    mockEnv.ENABLE_EVAL_HOOKS = false;
    const app = createApp();

    const res = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
    });

    expect(res.status).toBe(403);
    expect(res.body).toEqual({
      error: {
        code: 'EVAL_HOOKS_DISABLED',
        message: 'Evaluation hooks are disabled',
      },
    });
    expect(mockClientQuery).not.toHaveBeenCalled();
  });

  it('validates actor counts and coordinates', async () => {
    const app = createApp();

    const tooMany = await request(app).post('/api/eval/actors').send({
      riders: 501,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error.code).toBe('VALIDATION_ERROR');

    const badCapacity = await request(app).post('/api/eval/actors').send({
      riders: 1,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 0,
    });
    expect(badCapacity.status).toBe(400);
    expect(badCapacity.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('bulk creates actors in one transaction and returns exact contract shape', async () => {
    const app = createApp();

    const res = await request(app).post('/api/eval/actors').send({
      riders: 3,
      restaurants: 2,
      customers: 4,
      near: { lat: 28.6139, lng: 77.209 },
    });

    expect(res.status).toBe(201);
    expect(Object.keys(res.body).sort()).toEqual(['customers', 'restaurants', 'riders']);
    expect(res.body.riders).toHaveLength(3);
    expect(res.body.restaurants).toHaveLength(2);
    expect(res.body.customers).toHaveLength(4);
    expect(mockClientQuery).toHaveBeenCalledTimes(3);
    expect(mockPipelineGeoAdd).not.toHaveBeenCalled();

    for (const rider of res.body.riders) {
      expect(Object.keys(rider).sort()).toEqual(['capacity', 'id', 'token']);
      expect(rider.capacity).toBe(2);
      const claims = jwt.verify(rider.token, mockEnv.JWT_SECRET) as Record<string, unknown>;
      expect(claims.role).toBe('rider');
      expect(claims.actorId).toBe(rider.id);
      expect(claims.sub).not.toBe(rider.id);
    }

    for (const restaurant of res.body.restaurants) {
      expect(Object.keys(restaurant).sort()).toEqual(['id', 'token']);
      const claims = jwt.verify(restaurant.token, mockEnv.JWT_SECRET) as Record<string, unknown>;
      expect(claims.role).toBe('restaurant');
      expect(claims.actorId).toBe(restaurant.id);
      expect(claims.sub).not.toBe(restaurant.id);
    }

    for (const customer of res.body.customers) {
      expect(Object.keys(customer).sort()).toEqual(['id', 'token']);
      const claims = jwt.verify(customer.token, mockEnv.JWT_SECRET) as Record<string, unknown>;
      expect(claims.role).toBe('customer');
      expect(claims.actorId).toBe(customer.id);
      expect(claims.sub).toBe(customer.id);
    }
  });

  it('seeds rider coordinates and online TTL keys into Redis pipeline when REDIS_URL is set', async () => {
    mockEnv.REDIS_URL = 'redis://localhost:6379';
    const app = createApp();

    const res = await request(app).post('/api/eval/actors').send({
      riders: 2,
      restaurants: 1,
      customers: 1,
      near: { lat: 28.6139, lng: 77.209 },
      rider_capacity: 4,
    });

    expect(res.status).toBe(201);
    expect(mockConnect).toHaveBeenCalledTimes(1);
    expect(mockPipelineGeoAdd).toHaveBeenCalledTimes(2);
    expect(mockPipelineSet).toHaveBeenCalledTimes(4);
    expect(mockPipelineHset).toHaveBeenCalledTimes(2);
    expect(mockPipelineExpire).toHaveBeenCalledTimes(2);
    expect(mockPipelineExec).toHaveBeenCalledTimes(1);

    for (const rider of res.body.riders) {
      expect(rider.capacity).toBe(4);
      expect(mockPipelineGeoAdd).toHaveBeenCalledWith(
        'riders:geo',
        expect.any(Number),
        expect.any(Number),
        rider.id,
      );
      expect(mockPipelineSet).toHaveBeenCalledWith(`rider:online:${rider.id}`, '1', 'EX', 60);
      expect(mockPipelineSet).toHaveBeenCalledWith(`rider:exists:${rider.id}`, '1', 'EX', 300);
      expect(mockPipelineHset).toHaveBeenCalledWith(
        `rider:loc:${rider.id}`,
        expect.objectContaining({
          lat: expect.any(String),
          lng: expect.any(String),
          ts: expect.any(String),
        }),
      );
      expect(mockPipelineExpire).toHaveBeenCalledWith(`rider:loc:${rider.id}`, 300);
    }
  });
});
