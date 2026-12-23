import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQuery,
  mockOnRiderLocationUpdated,
  redisStrings,
  redisHashes,
  redisTtls,
  redisGeo,
  pipelineCalls,
  mockZrem,
  mockGeosearch,
  mockPipelineExecCount,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockOnRiderLocationUpdated: vi.fn(),
  redisStrings: new Map<string, string>(),
  redisHashes: new Map<string, Record<string, string>>(),
  redisTtls: new Map<string, number>(),
  redisGeo: new Map<string, Map<string, { lat: number; lng: number }>>(),
  pipelineCalls: [] as Array<unknown[]>,
  mockZrem: vi.fn(),
  mockGeosearch: vi.fn(),
  mockPipelineExecCount: { count: 0 },
}));

const fakeRedis = {
  status: 'ready',
  connect: vi.fn(async () => undefined),
  exists: vi.fn(async (...keys: string[]) => {
    let found = 0;
    for (const key of keys) {
      if (redisStrings.has(key) || redisHashes.has(key)) {
        found += 1;
      }
    }
    return found;
  }),
  set: vi.fn(async (key: string, value: string, mode?: string, ttl?: number, flag?: string) => {
    if (flag === 'NX' && redisStrings.has(key)) {
      return null;
    }
    redisStrings.set(key, value);
    if (mode === 'EX' && typeof ttl === 'number') {
      redisTtls.set(key, ttl);
    }
    return 'OK';
  }),
  del: vi.fn(async (...keys: string[]) => {
    let deleted = 0;
    for (const key of keys) {
      if (redisStrings.delete(key)) deleted += 1;
      if (redisHashes.delete(key)) deleted += 1;
      redisTtls.delete(key);
    }
    return deleted;
  }),
  hgetall: vi.fn(async (key: string) => ({ ...(redisHashes.get(key) ?? {}) })),
  geosearch: (...args: unknown[]) => mockGeosearch(...args),
  zrem: async (key: string, ...members: string[]) => {
    mockZrem(key, ...members);
    const bucket = redisGeo.get(key);
    if (!bucket) return 0;
    let removed = 0;
    for (const member of members) {
      if (bucket.delete(member)) removed += 1;
    }
    return removed;
  },
  pipeline: () => {
    const ops: Array<() => unknown> = [];
    const chain = {
      geoadd(key: string, lng: number, lat: number, member: string) {
        pipelineCalls.push(['geoadd', key, lng, lat, member]);
        ops.push(() => {
          let bucket = redisGeo.get(key);
          if (!bucket) {
            bucket = new Map();
            redisGeo.set(key, bucket);
          }
          bucket.set(member, { lat, lng });
          return 1;
        });
        return chain;
      },
      set(key: string, value: string, mode?: string, ttl?: number) {
        pipelineCalls.push(['set', key, value, mode, ttl]);
        ops.push(() => {
          redisStrings.set(key, value);
          if (mode === 'EX' && typeof ttl === 'number') {
            redisTtls.set(key, ttl);
          }
          return 'OK';
        });
        return chain;
      },
      hset(key: string, fields: Record<string, string>) {
        pipelineCalls.push(['hset', key, fields]);
        ops.push(() => {
          const existing = redisHashes.get(key) ?? {};
          redisHashes.set(key, { ...existing, ...fields });
          return Object.keys(fields).length;
        });
        return chain;
      },
      expire(key: string, ttl: number) {
        pipelineCalls.push(['expire', key, ttl]);
        ops.push(() => {
          redisTtls.set(key, ttl);
          return 1;
        });
        return chain;
      },
      exists(key: string) {
        pipelineCalls.push(['exists', key]);
        ops.push(() => (redisStrings.has(key) || redisHashes.has(key) ? 1 : 0));
        return chain;
      },
      async exec(): Promise<Array<[Error | null, unknown]>> {
        mockPipelineExecCount.count += 1;
        return ops.map((op) => [null, op()]);
      },
    };
    return chain;
  },
};

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
  };
});

vi.mock('../src/redis/client.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/redis/client.js')>();
  return {
    ...actual,
    getRedisClient: () => fakeRedis,
  };
});

vi.mock('../src/modules/tracking/tracking.hooks.js', () => ({
  onRiderLocationUpdated: (...args: unknown[]) => mockOnRiderLocationUpdated(...args),
}));

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import {
  findNearestOnlineRiders,
  getRiderLiveLocation,
  isRiderOnline,
  riderExistsKey,
  riderLocationKey,
  riderOnlineKey,
  RIDERS_GEO_KEY,
} from '../src/modules/riders/riders.geo.js';

const RIDER_A_USER_ID = '33333333-3333-4333-8333-111111111111';
const RIDER_A_ID = '33333333-3333-4333-8333-222222222222';
const RIDER_B_ID = '33333333-3333-4333-8333-333333333333';
const RIDER_C_ID = '33333333-3333-4333-8333-444444444444';
const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';

const riderAToken = signAccessToken({ sub: RIDER_A_USER_ID, role: 'rider', actorId: RIDER_A_ID });
const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const adminToken = signAccessToken({ sub: ADMIN_ID, role: 'admin', actorId: ADMIN_ID });

describe('M3 Riders Location Ingestion & Redis GEO', () => {
  beforeEach(() => {
    mockQuery.mockReset();
    mockOnRiderLocationUpdated.mockReset();
    mockZrem.mockReset();
    mockGeosearch.mockReset();
    redisStrings.clear();
    redisHashes.clear();
    redisTtls.clear();
    redisGeo.clear();
    pipelineCalls.length = 0;
    mockPipelineExecCount.count = 0;
    mockOnRiderLocationUpdated.mockResolvedValue(undefined);
    mockQuery.mockResolvedValue({ rows: [{ id: RIDER_A_ID }] });
  });

  describe('POST /api/riders/:id/location', () => {
    it('enforces auth, role, and ownership', async () => {
      const app = createApp();

      const unauth = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(unauth.status).toBe(401);

      const asCustomer = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(asCustomer.status).toBe(403);
      expect(asCustomer.body.error.code).toBe('FORBIDDEN');

      const otherRider = await request(app)
        .post(`/api/riders/${RIDER_B_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(otherRider.status).toBe(403);
      expect(otherRider.body.error.code).toBe('FORBIDDEN');

      const asAdmin = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(asAdmin.status).toBe(200);
      expect(asAdmin.body.rider_id).toBe(RIDER_A_ID);
    });

    it('validates rider UUID and coordinate/telemetry bounds', async () => {
      const app = createApp();

      const badId = await request(app)
        .post('/api/riders/not-a-uuid/location')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ lat: 28.61, lng: 77.2 });
      expect(badId.status).toBe(400);
      expect(badId.body.error.code).toBe('VALIDATION_ERROR');

      const badCoords = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 95, lng: -181, heading: 400, speed_kmh: 250 });
      expect(badCoords.status).toBe(400);
      expect(badCoords.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('returns 404 RIDER_NOT_FOUND for unknown riders without writing to Redis GEO', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const app = createApp();
      const res = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ lat: 28.61, lng: 77.2 });

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('RIDER_NOT_FOUND');
      expect(redisGeo.size).toBe(0);
    });

    it('writes GEOADD, online EX 60, HSET, EXPIRE 300 in one pipeline and invokes tracking hook', async () => {
      const app = createApp();
      const res = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 28.6139, lng: 77.209, heading: 180, speed_kmh: 32.5 });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        rider_id: RIDER_A_ID,
        lat: 28.6139,
        lng: 77.209,
        online_ttl_seconds: 60,
      });
      expect(typeof res.body.timestamp).toBe('string');

      expect(mockPipelineExecCount.count).toBe(1);
      expect(pipelineCalls).toEqual([
        ['geoadd', RIDERS_GEO_KEY, 77.209, 28.6139, RIDER_A_ID],
        ['set', riderOnlineKey(RIDER_A_ID), '1', 'EX', 60],
        [
          'hset',
          riderLocationKey(RIDER_A_ID),
          expect.objectContaining({
            lat: '28.6139',
            lng: '77.209',
            ts: expect.any(String),
            heading: '180',
            speed_kmh: '32.5',
          }),
        ],
        ['expire', riderLocationKey(RIDER_A_ID), 300],
      ]);

      expect(redisTtls.get(riderOnlineKey(RIDER_A_ID))).toBe(60);
      expect(redisTtls.get(riderLocationKey(RIDER_A_ID))).toBe(300);
      expect(redisTtls.get(riderExistsKey(RIDER_A_ID))).toBe(300);

      expect(mockOnRiderLocationUpdated).toHaveBeenCalledTimes(1);
      expect(mockOnRiderLocationUpdated).toHaveBeenCalledWith(
        RIDER_A_ID,
        expect.objectContaining({
          lat: 28.6139,
          lng: 77.209,
          heading: 180,
          speed_kmh: 32.5,
          ts: expect.any(Number),
        }),
      );
    });

    it('throttles Postgres checkpoints and skips repeated existence SELECTs within TTL', async () => {
      const app = createApp();

      const first = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 28.6139, lng: 77.209 });
      expect(first.status).toBe(200);

      const second = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 28.6145, lng: 77.21 });
      expect(second.status).toBe(200);

      const selectCalls = mockQuery.mock.calls.filter((call) =>
        String(call[0]).includes('SELECT id FROM riders'),
      );
      const updateCalls = mockQuery.mock.calls.filter((call) =>
        String(call[0]).includes('UPDATE riders'),
      );

      expect(selectCalls).toHaveLength(1);
      expect(updateCalls).toHaveLength(1);
      expect(updateCalls[0]?.[1]).toEqual([28.6139, 77.209, RIDER_A_ID]);
    });

    it('does not fail the ping if onRiderLocationUpdated hook throws', async () => {
      const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockOnRiderLocationUpdated.mockRejectedValueOnce(new Error('pubsub blip'));

      const app = createApp();
      const res = await request(app)
        .post(`/api/riders/${RIDER_A_ID}/location`)
        .set('Authorization', `Bearer ${riderAToken}`)
        .send({ lat: 28.6139, lng: 77.209 });

      expect(res.status).toBe(200);
      expect(consoleSpy).toHaveBeenCalled();
      consoleSpy.mockRestore();
    });
  });

  describe('Redis GEO helpers', () => {
    it('returns online riders sorted by distance, lazily prunes expired riders, and respects excludeRiderIds', async () => {
      // Seed geo bucket: B is closest (offline), A is middle (online, excluded), C is online.
      const extraOnlineId = '33333333-3333-4333-8333-555555555555';
      redisStrings.set(riderOnlineKey(RIDER_A_ID), '1');
      redisStrings.set(riderOnlineKey(RIDER_C_ID), '1');
      redisStrings.set(riderOnlineKey(extraOnlineId), '1');
      // RIDER_B_ID has NO online heartbeat key (expired >60s).

      redisGeo.set(
        RIDERS_GEO_KEY,
        new Map([
          [RIDER_B_ID, { lat: 28.614, lng: 77.209 }],
          [RIDER_A_ID, { lat: 28.615, lng: 77.21 }],
          [RIDER_C_ID, { lat: 28.618, lng: 77.212 }],
          [extraOnlineId, { lat: 28.625, lng: 77.22 }],
        ]),
      );

      mockGeosearch.mockResolvedValueOnce([
        [RIDER_B_ID, '0.25', ['77.209', '28.614']],
        [RIDER_A_ID, '0.75', ['77.21', '28.615']],
        [RIDER_C_ID, '1.40', ['77.212', '28.618']],
        [extraOnlineId, '2.80', ['77.22', '28.625']],
      ]);

      const result = await findNearestOnlineRiders({
        lat: 28.6139,
        lng: 77.209,
        radiusKm: 5,
        limit: 10,
        excludeRiderIds: [RIDER_A_ID],
      });

      expect(mockGeosearch).toHaveBeenCalledWith(
        RIDERS_GEO_KEY,
        'FROMLONLAT',
        77.209,
        28.6139,
        'BYRADIUS',
        5,
        'km',
        'ASC',
        'COUNT',
        10,
        'WITHDIST',
        'WITHCOORD',
      );
      expect(mockPipelineExecCount.count).toBe(1);
      expect(mockZrem).toHaveBeenCalledWith(RIDERS_GEO_KEY, RIDER_B_ID);
      expect(redisGeo.get(RIDERS_GEO_KEY)?.has(RIDER_B_ID)).toBe(false);
      expect(result).toEqual([
        { riderId: RIDER_C_ID, distanceKm: 1.4, lat: 28.618, lng: 77.212 },
        { riderId: extraOnlineId, distanceKm: 2.8, lat: 28.625, lng: 77.22 },
      ]);
    });

    it('exposes isRiderOnline and getRiderLiveLocation accurately', async () => {
      expect(await isRiderOnline(RIDER_A_ID)).toBe(false);
      expect(await getRiderLiveLocation(RIDER_A_ID)).toBeNull();

      redisStrings.set(riderOnlineKey(RIDER_A_ID), '1');
      redisHashes.set(riderLocationKey(RIDER_A_ID), {
        lat: '28.6139',
        lng: '77.209',
        ts: '1734972000000',
        heading: '90',
        speed_kmh: '28.4',
      });

      expect(await isRiderOnline(RIDER_A_ID)).toBe(true);
      expect(await getRiderLiveLocation(RIDER_A_ID)).toEqual({
        lat: 28.6139,
        lng: 77.209,
        ts: 1734972000000,
        heading: 90,
        speed_kmh: 28.4,
      });
    });
  });

  describe('OpenAPI docs', () => {
    it('documents POST /api/riders/{id}/location in /docs.json', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(res.body.paths['/api/riders/{id}/location']).toBeDefined();
    });
  });
});
