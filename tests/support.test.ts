import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockQuery,
  mockIsRiderOnline,
  mockGetRiderLiveLocation,
  mockGenerateContent,
  mockEnv,
} = vi.hoisted(() => ({
  mockQuery: vi.fn(),
  mockIsRiderOnline: vi.fn(),
  mockGetRiderLiveLocation: vi.fn(),
  mockGenerateContent: vi.fn(),
  mockEnv: {
    NODE_ENV: 'test' as const,
    PORT: 4000,
    DATABASE_URL: '',
    REDIS_URL: 'redis://localhost:6379',
    JWT_SECRET: 'test_jwt_secret',
    WEBHOOK_SECRET: 'test_webhook_secret',
    ENABLE_EVAL_HOOKS: true,
    DISABLE_RATE_LIMIT: true,
    GEMINI_API_KEY: 'test-gemini-key',
    GEMINI_MODEL: 'gemini-3.5-flash-lite',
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
    query: (...args: unknown[]) => mockQuery(...args),
  };
});

vi.mock('../src/modules/riders/riders.geo.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/modules/riders/riders.geo.js')>();
  return {
    ...actual,
    isRiderOnline: (...args: unknown[]) => mockIsRiderOnline(...args),
    getRiderLiveLocation: (...args: unknown[]) => mockGetRiderLiveLocation(...args),
  };
});

vi.mock('@google/genai', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google/genai')>();
  class MockGoogleGenAI {
    models = {
      generateContent: (...args: unknown[]) => mockGenerateContent(...args),
    };
    constructor(_opts: unknown) {}
  }
  return {
    ...actual,
    GoogleGenAI: MockGoogleGenAI,
  };
});

import { createApp } from '../src/app.js';
import { signAccessToken } from '../src/middleware/auth.js';
import { classifyOrderDelay } from '../src/modules/support/delayClassifier.js';
import type {
  DispatchAttemptsToolResult,
  OrderStatusToolResult,
  OrderTimelineToolResult,
} from '../src/modules/support/support.tools.js';

const CUSTOMER_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CUSTOMER_ID = '11111111-1111-4111-8111-999999999999';
const RESTAURANT_ID = '22222222-2222-4222-8222-222222222222';
const RIDER_ID = '33333333-3333-4333-8333-222222222222';
const ORDER_ID = '55555555-5555-4555-8555-555555555555';
const SPOOFED_ORDER_ID = '99999999-9999-4999-8999-999999999999';

const customerToken = signAccessToken({ sub: CUSTOMER_ID, role: 'customer', actorId: CUSTOMER_ID });
const otherCustomerToken = signAccessToken({
  sub: OTHER_CUSTOMER_ID,
  role: 'customer',
  actorId: OTHER_CUSTOMER_ID,
});

function makeOrderStatus(overrides: Partial<OrderStatusToolResult> = {}): OrderStatusToolResult {
  return {
    id: ORDER_ID,
    status: 'READY',
    payment_status: 'PAID',
    rider_id: null,
    total: 25,
    pickup_lat: 28.6139,
    pickup_lng: 77.209,
    dropoff_lat: 28.65,
    dropoff_lng: 77.209,
    created_at: '2026-12-24T03:00:00.000Z',
    accepted_at: '2026-12-24T03:02:00.000Z',
    ready_at: '2026-12-24T03:15:00.000Z',
    picked_up_at: null,
    delivered_at: null,
    ...overrides,
  };
}

function makeTimeline(overrides: Partial<OrderTimelineToolResult> = {}): OrderTimelineToolResult {
  return {
    order_id: ORDER_ID,
    events: [],
    elapsed_total_minutes: 20,
    elapsed_in_current_status_minutes: 5,
    ...overrides,
  };
}

function makeDispatch(
  overrides: Partial<DispatchAttemptsToolResult> = {},
): DispatchAttemptsToolResult {
  return {
    order_id: ORDER_ID,
    total_offers: 0,
    pending_offers: 0,
    expired_offers: 0,
    declined_offers: 0,
    accepted_offers: 0,
    latest_offer_status: null,
    ...overrides,
  };
}

function mockOrderDbQueries(options: {
  status?: string;
  payment_status?: string;
  rider_id?: string | null;
  ready_at?: Date | null;
  offers?: Array<{ status: string }>;
  rider_online?: boolean;
}) {
  const status = options.status ?? 'READY';
  const paymentStatus = options.payment_status ?? 'PAID';
  const riderId = options.rider_id === undefined ? null : options.rider_id;
  const createdAt = new Date(Date.now() - 20 * 60_000);
  const readyAt = options.ready_at === undefined ? new Date(Date.now() - 5 * 60_000) : options.ready_at;

  mockIsRiderOnline.mockResolvedValue(options.rider_online ?? true);
  mockGetRiderLiveLocation.mockResolvedValue(
    riderId ? { lat: 28.62, lng: 77.209, ts: Date.now(), speed_kmh: 24 } : null,
  );

  mockQuery.mockImplementation(async (sql: string) => {
    if (sql.includes('SELECT id, customer_id, restaurant_id, rider_id')) {
      return {
        rows: [
          {
            id: ORDER_ID,
            customer_id: CUSTOMER_ID,
            restaurant_id: RESTAURANT_ID,
            rider_id: riderId,
          },
        ],
      };
    }
    if (sql.includes('SELECT') && sql.includes('total,') && sql.includes('FROM orders')) {
      return {
        rows: [
          {
            id: ORDER_ID,
            status,
            payment_status: paymentStatus,
            rider_id: riderId,
            total: '25.00',
            pickup_lat: 28.6139,
            pickup_lng: 77.209,
            dropoff_lat: 28.65,
            dropoff_lng: 77.209,
            created_at: createdAt,
            accepted_at: new Date(Date.now() - 18 * 60_000),
            ready_at: readyAt,
            picked_up_at: status === 'PICKED_UP' ? new Date(Date.now() - 8 * 60_000) : null,
            delivered_at: status === 'DELIVERED' ? new Date() : null,
          },
        ],
      };
    }
    if (sql.includes('FROM order_events')) {
      return {
        rows: [
          {
            id: '1',
            from_status: null,
            to_status: 'PLACED',
            actor_role: 'customer',
            metadata: {},
            created_at: createdAt,
          },
        ],
      };
    }
    if (sql.includes('SELECT created_at, status, delivered_at')) {
      return {
        rows: [
          {
            created_at: createdAt,
            status,
            delivered_at: status === 'DELIVERED' ? new Date() : null,
          },
        ],
      };
    }
    if (sql.includes('LEFT JOIN riders r ON r.id = o.rider_id')) {
      return {
        rows: [
          {
            id: ORDER_ID,
            status,
            payment_status: paymentStatus,
            rider_id: riderId,
            pickup_lat: 28.6139,
            pickup_lng: 77.209,
            dropoff_lat: 28.65,
            dropoff_lng: 77.209,
            rider_last_lat: riderId ? 28.62 : null,
            rider_last_lng: riderId ? 77.209 : null,
            rider_last_seen_at: riderId ? new Date() : null,
          },
        ],
      };
    }
    if (sql.includes('FROM rider_offers')) {
      return { rows: options.offers ?? [] };
    }
    throw new Error(`Unexpected SQL in support test: ${sql}`);
  });
}

describe('M7 Grounded AI Support & Ops Delay Classification', () => {
  beforeEach(() => {
    mockEnv.GEMINI_API_KEY = 'test-gemini-key';
    mockEnv.GEMINI_MODEL = 'gemini-3.5-flash-lite';
    mockEnv.REDIS_URL = 'redis://localhost:6379';
    mockQuery.mockReset();
    mockIsRiderOnline.mockReset();
    mockGetRiderLiveLocation.mockReset();
    mockGenerateContent.mockReset();
  });

  describe('delayClassifier', () => {
    const nowMs = Date.parse('2026-12-24T03:30:00.000Z');

    it('classifies all required delay categories deterministically', () => {
      expect(
        classifyOrderDelay({
          order: makeOrderStatus({ status: 'PLACED', payment_status: 'PENDING' }),
          timeline: makeTimeline(),
          dispatchAttempts: makeDispatch(),
          riderOnline: null,
          eta: null,
          nowMs,
        }).delay_category,
      ).toBe('PAYMENT_PENDING');

      expect(
        classifyOrderDelay({
          order: makeOrderStatus({
            status: 'ACCEPTED',
            accepted_at: '2026-12-24T03:05:00.000Z', // 25 min ago
          }),
          timeline: makeTimeline(),
          dispatchAttempts: makeDispatch(),
          riderOnline: null,
          eta: null,
          nowMs,
        }),
      ).toMatchObject({ delay_category: 'RESTAURANT_PREP_DELAY', severity: 'medium' });

      const cascade = classifyOrderDelay({
        order: makeOrderStatus({ status: 'READY', rider_id: null }),
        timeline: makeTimeline(),
        dispatchAttempts: makeDispatch({
          total_offers: 3,
          expired_offers: 2,
          pending_offers: 1,
          latest_offer_status: 'PENDING',
        }),
        riderOnline: null,
        eta: null,
        nowMs,
      });
      expect(cascade.delay_category).toBe('DISPATCH_TIMEOUT_CASCADE');
      expect(cascade.severity).toBe('high');
      expect(cascade.signals.some((s) => s.includes('2 expired rider offers'))).toBe(true);

      expect(
        classifyOrderDelay({
          order: makeOrderStatus({
            status: 'READY',
            rider_id: null,
            ready_at: '2026-12-24T03:26:00.000Z', // 4 min ago
          }),
          timeline: makeTimeline(),
          dispatchAttempts: makeDispatch({ total_offers: 0, expired_offers: 0 }),
          riderOnline: null,
          eta: null,
          nowMs,
        }).delay_category,
      ).toBe('NO_RIDER_AVAILABLE');

      const offline = classifyOrderDelay({
        order: makeOrderStatus({ status: 'PICKED_UP', rider_id: RIDER_ID }),
        timeline: makeTimeline(),
        dispatchAttempts: makeDispatch({ total_offers: 1, accepted_offers: 1 }),
        riderOnline: false,
        eta: null,
        nowMs,
      });
      expect(offline.delay_category).toBe('RIDER_OFFLINE');
      expect(offline.severity).toBe('high');
      expect(offline.signals.some((s) => s.includes('>60s silent'))).toBe(true);

      expect(
        classifyOrderDelay({
          order: makeOrderStatus({
            status: 'PICKED_UP',
            rider_id: RIDER_ID,
            picked_up_at: '2026-12-24T03:00:00.000Z', // 30 min ago
          }),
          timeline: makeTimeline(),
          dispatchAttempts: makeDispatch(),
          riderOnline: true,
          eta: null,
          nowMs,
        }).delay_category,
      ).toBe('DELIVERY_TRANSIT_DELAY');

      expect(
        classifyOrderDelay({
          order: makeOrderStatus({
            status: 'READY',
            rider_id: RIDER_ID,
            ready_at: '2026-12-24T03:28:00.000Z',
          }),
          timeline: makeTimeline(),
          dispatchAttempts: makeDispatch(),
          riderOnline: true,
          eta: { distance_km: 4.0, eta_minutes: 13, estimated_arrival_iso: '2026-12-24T03:43:00.000Z' },
          nowMs,
        }),
      ).toMatchObject({ delay_category: 'ON_TIME', severity: 'none' });
    });
  });

  describe('POST /api/support/ask auth & validation', () => {
    it('returns 401 without token, 400 on bad payload, 404 when missing, and 403 for unrelated user', async () => {
      const app = createApp();

      const unauth = await request(app)
        .post('/api/support/ask')
        .send({ order_id: ORDER_ID, question: 'Where is my order?' });
      expect(unauth.status).toBe(401);

      const badBody = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ order_id: 'not-a-uuid', question: '' });
      expect(badBody.status).toBe(400);
      expect(badBody.body.error.code).toBe('VALIDATION_ERROR');

      mockQuery.mockResolvedValueOnce({ rows: [] });
      const missing = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ order_id: ORDER_ID, question: 'Where is my order?' });
      expect(missing.status).toBe(404);
      expect(missing.body.error.code).toBe('ORDER_NOT_FOUND');

      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: ORDER_ID,
            customer_id: CUSTOMER_ID,
            restaurant_id: RESTAURANT_ID,
            rider_id: null,
          },
        ],
      });
      const forbidden = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${otherCustomerToken}`)
        .send({ order_id: ORDER_ID, question: 'Where is my order?' });
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');
    });
  });

  describe('Gemini tool-calling loop & grounded fallback', () => {
    it('executes Gemini requested tools strictly for the authorized orderId and returns gemini_tools mode', async () => {
      mockOrderDbQueries({
        status: 'READY',
        rider_id: null,
        offers: [{ status: 'EXPIRED' }, { status: 'EXPIRED' }],
      });

      mockGenerateContent
        .mockResolvedValueOnce({
          functionCalls: [
            { name: 'get_order_status', args: { order_id: SPOOFED_ORDER_ID } },
            { name: 'get_live_rider_eta', args: { order_id: SPOOFED_ORDER_ID } },
            { name: 'get_dispatch_attempts', args: { order_id: SPOOFED_ORDER_ID } },
          ],
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  { functionCall: { name: 'get_order_status', args: { order_id: SPOOFED_ORDER_ID } } },
                  { functionCall: { name: 'get_live_rider_eta', args: { order_id: SPOOFED_ORDER_ID } } },
                  { functionCall: { name: 'get_dispatch_attempts', args: { order_id: SPOOFED_ORDER_ID } } },
                ],
              },
            },
          ],
        })
        .mockImplementationOnce(async (req: { contents: Array<{ role: string; parts: Array<{ functionResponse?: { name: string; response: { result: { id?: string; order_id?: string } } } }> }> }) => {
          const toolTurn = req.contents[req.contents.length - 1]!;
          const statusResult = toolTurn.parts[0]!.functionResponse!.response.result;
          const etaResult = toolTurn.parts[1]!.functionResponse!.response.result;
          const dispatchResult = toolTurn.parts[2]!.functionResponse!.response.result;
          // Ensure prompt-injected spoofed order_id was ignored in favor of authorized ORDER_ID.
          expect(statusResult.id).toBe(ORDER_ID);
          expect(etaResult.order_id).toBe(ORDER_ID);
          expect(dispatchResult.order_id).toBe(ORDER_ID);

          return {
            functionCalls: undefined,
            text: `Your order is READY. Two rider offers expired while finding a courier.`,
          };
        });

      const app = createApp();
      const res = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ orderId: ORDER_ID, message: 'Why is my order late?' });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        order_id: ORDER_ID,
        order_status: 'READY',
        payment_status: 'PAID',
        rider_id: null,
        grounded: true,
        mode: 'gemini_tools',
        tools_called: ['get_order_status', 'get_live_rider_eta', 'get_dispatch_attempts'],
        delay_classification: {
          delay_category: 'DISPATCH_TIMEOUT_CASCADE',
          severity: 'high',
        },
      });
      expect(res.body.answer).toContain('READY');
    });

    it('falls back deterministically when GEMINI_API_KEY is blank, when Gemini throws, or when get_order_status is skipped', async () => {
      const app = createApp();

      // 1. Blank API key
      mockEnv.GEMINI_API_KEY = '';
      mockOrderDbQueries({
        status: 'READY',
        rider_id: null,
        offers: [{ status: 'EXPIRED' }],
      });
      const blankRes = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ order_id: ORDER_ID, question: 'Where is my order?' });

      expect(blankRes.status).toBe(200);
      expect(blankRes.body).toMatchObject({
        order_id: ORDER_ID,
        order_status: 'READY',
        grounded: true,
        mode: 'deterministic_fallback',
        delay_classification: { delay_category: 'DISPATCH_TIMEOUT_CASCADE' },
      });
      expect(blankRes.body.answer).toContain('READY');
      expect(blankRes.body.tools_called).toEqual([
        'get_order_status',
        'get_order_timeline',
        'get_live_rider_eta',
        'get_dispatch_attempts',
      ]);
      expect(mockGenerateContent).not.toHaveBeenCalled();

      // 2. Gemini throws error
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      mockEnv.GEMINI_API_KEY = 'test-gemini-key';
      mockGenerateContent.mockRejectedValueOnce(new Error('Gemini rate limit'));
      mockOrderDbQueries({
        status: 'PICKED_UP',
        rider_id: RIDER_ID,
        rider_online: false,
      });

      const errRes = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ order_id: ORDER_ID, question: 'Why is my order late?' });

      expect(errRes.status).toBe(200);
      expect(errRes.body).toMatchObject({
        order_status: 'PICKED_UP',
        grounded: true,
        mode: 'deterministic_fallback',
        delay_classification: { delay_category: 'RIDER_OFFLINE', severity: 'high' },
      });
      expect(errRes.body.answer).toContain('PICKED_UP');
      errorSpy.mockRestore();

      // 3. Gemini answers without calling get_order_status -> guardrail triggers fallback
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockGenerateContent.mockResolvedValueOnce({
        functionCalls: undefined,
        text: 'Your order is probably DELIVERED!',
      });
      mockOrderDbQueries({
        status: 'PLACED',
        payment_status: 'PENDING',
      });

      const ungroundedRes = await request(app)
        .post('/api/support/ask')
        .set('Authorization', `Bearer ${customerToken}`)
        .send({ order_id: ORDER_ID, question: 'Where is my order?' });

      expect(ungroundedRes.status).toBe(200);
      expect(ungroundedRes.body).toMatchObject({
        order_status: 'PLACED',
        payment_status: 'PENDING',
        grounded: true,
        mode: 'deterministic_fallback',
        delay_classification: { delay_category: 'PAYMENT_PENDING' },
      });
      expect(ungroundedRes.body.answer).toContain('PLACED');
      expect(ungroundedRes.body.answer).not.toContain('DELIVERED');
      warnSpy.mockRestore();
    });
  });

  describe('OpenAPI docs', () => {
    it('documents POST /api/support/ask in /docs.json', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(res.body.paths['/api/support/ask']?.post).toBeDefined();
    });
  });
});
