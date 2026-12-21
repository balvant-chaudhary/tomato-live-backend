import bcrypt from 'bcryptjs';
import express from 'express';
import jwt from 'jsonwebtoken';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockClientQuery = vi.fn();
const mockQuery = vi.fn();

vi.mock('../src/db/pool.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/db/pool.js')>();
  return {
    ...actual,
    query: (...args: unknown[]) => mockQuery(...args),
    withTransaction: async <T>(fn: (client: { query: typeof mockClientQuery }) => Promise<T>): Promise<T> =>
      fn({ query: mockClientQuery }),
  };
});

import { createApp } from '../src/app.js';
import { env } from '../src/config/env.js';
import { authenticate, requireRole, signAccessToken } from '../src/middleware/auth.js';
import { errorHandler } from '../src/middleware/errorHandler.js';

describe('M1 Auth, Roles, Validation, and OpenAPI', () => {
  beforeEach(() => {
    mockClientQuery.mockReset();
    mockQuery.mockReset();
  });

  describe('POST /api/auth/register', () => {
    it('rejects invalid input and missing restaurant coordinates', async () => {
      const app = createApp();

      const badEmail = await request(app).post('/api/auth/register').send({
        email: 'not-an-email',
        password: '123',
        name: '',
        role: 'customer',
      });
      expect(badEmail.status).toBe(400);
      expect(badEmail.body.error.code).toBe('VALIDATION_ERROR');

      const missingCoords = await request(app).post('/api/auth/register').send({
        email: 'bistro@example.com',
        password: 'password123',
        name: 'Tomato Bistro',
        role: 'restaurant',
      });
      expect(missingCoords.status).toBe(400);
      expect(missingCoords.body.error.code).toBe('VALIDATION_ERROR');

      const partialRiderCoords = await request(app).post('/api/auth/register').send({
        email: 'rider@example.com',
        password: 'password123',
        name: 'Fast Rider',
        role: 'rider',
        lat: 28.61,
      });
      expect(partialRiderCoords.status).toBe(400);
      expect(partialRiderCoords.body.error.code).toBe('VALIDATION_ERROR');
    });

    it('registers a restaurant inside a transaction and returns linked actorId + JWT', async () => {
      const userId = '11111111-1111-4111-8111-111111111111';
      const restaurantId = '22222222-2222-4222-8222-222222222222';

      mockClientQuery
        .mockResolvedValueOnce({
          rows: [{ id: userId, email: 'chef@example.com', name: 'Spice Hub', role: 'restaurant' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: restaurantId }],
        });

      const app = createApp();
      const res = await request(app).post('/api/auth/register').send({
        email: 'Chef@Example.com',
        password: 'password123',
        name: 'Spice Hub',
        role: 'restaurant',
        lat: 28.6139,
        lng: 77.209,
      });

      expect(res.status).toBe(201);
      expect(res.body.user).toEqual({
        id: userId,
        email: 'chef@example.com',
        name: 'Spice Hub',
        role: 'restaurant',
        actorId: restaurantId,
      });

      const decoded = jwt.verify(res.body.token, env.JWT_SECRET) as Record<string, unknown>;
      expect(decoded).toMatchObject({
        sub: userId,
        role: 'restaurant',
        actorId: restaurantId,
        email: 'chef@example.com',
      });
      expect(mockClientQuery).toHaveBeenCalledTimes(2);
    });

    it('registers a rider with default capacity 2', async () => {
      const userId = '33333333-3333-4333-8333-333333333333';
      const riderId = '44444444-4444-4444-8444-444444444444';

      mockClientQuery
        .mockResolvedValueOnce({
          rows: [{ id: userId, email: 'rider@example.com', name: 'Alex Rider', role: 'rider' }],
        })
        .mockResolvedValueOnce({
          rows: [{ id: riderId }],
        });

      const app = createApp();
      const res = await request(app).post('/api/auth/register').send({
        email: 'rider@example.com',
        password: 'password123',
        name: 'Alex Rider',
        role: 'rider',
      });

      expect(res.status).toBe(201);
      expect(res.body.user.actorId).toBe(riderId);
      const riderInsertCall = mockClientQuery.mock.calls[1];
      expect(riderInsertCall?.[1]?.[1]).toBe(2);
    });

    it('returns 409 Conflict for duplicate email', async () => {
      mockClientQuery.mockRejectedValueOnce({ code: '23505' });

      const app = createApp();
      const res = await request(app).post('/api/auth/register').send({
        email: 'dup@example.com',
        password: 'password123',
        name: 'Duplicate User',
        role: 'customer',
      });

      expect(res.status).toBe(409);
      expect(res.body).toEqual({
        error: {
          code: 'EMAIL_EXISTS',
          message: 'An account with this email already exists',
        },
      });
    });
  });

  describe('POST /api/auth/login', () => {
    it('returns token and resolved actorId for valid credentials', async () => {
      const userId = '55555555-5555-4555-8555-555555555555';
      const riderId = '66666666-6666-4666-8666-666666666666';
      const hash = await bcrypt.hash('secret123', 4);

      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: userId,
            email: 'rider2@example.com',
            name: 'Rider Two',
            role: 'rider',
            password_hash: hash,
            actor_id: riderId,
          },
        ],
      });

      const app = createApp();
      const res = await request(app).post('/api/auth/login').send({
        email: 'RIDER2@example.com',
        password: 'secret123',
      });

      expect(res.status).toBe(200);
      expect(res.body.user).toEqual({
        id: userId,
        email: 'rider2@example.com',
        name: 'Rider Two',
        role: 'rider',
        actorId: riderId,
      });

      const decoded = jwt.verify(res.body.token, env.JWT_SECRET) as Record<string, unknown>;
      expect(decoded).toMatchObject({
        sub: userId,
        role: 'rider',
        actorId: riderId,
      });
    });

    it('rejects wrong password with 401', async () => {
      const hash = await bcrypt.hash('correct-password', 4);
      mockQuery.mockResolvedValueOnce({
        rows: [
          {
            id: '77777777-7777-4777-8777-777777777777',
            email: 'cust@example.com',
            name: 'Cust',
            role: 'customer',
            password_hash: hash,
            actor_id: '77777777-7777-4777-8777-777777777777',
          },
        ],
      });

      const app = createApp();
      const res = await request(app).post('/api/auth/login').send({
        email: 'cust@example.com',
        password: 'wrong-password',
      });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
    });
  });

  describe('GET /api/auth/me and role middleware', () => {
    it('rejects missing, invalid, and expired tokens', async () => {
      const app = createApp();

      const missing = await request(app).get('/api/auth/me');
      expect(missing.status).toBe(401);
      expect(missing.body.error.code).toBe('UNAUTHORIZED');

      const invalid = await request(app)
        .get('/api/auth/me')
        .set('Authorization', 'Bearer not-a-jwt');
      expect(invalid.status).toBe(401);
      expect(invalid.body.error.code).toBe('INVALID_TOKEN');

      const expiredToken = signAccessToken(
        { sub: 'u1', role: 'customer', actorId: 'u1' },
        -10,
      );
      const expired = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${expiredToken}`);
      expect(expired.status).toBe(401);
      expect(expired.body.error.code).toBe('TOKEN_EXPIRED');
    });

    it('returns req.user from minimal { sub, role, actorId } JWT', async () => {
      const app = createApp();
      const token = signAccessToken({
        sub: 'user-123',
        role: 'rider',
        actorId: 'rider-456',
      });

      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${token}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        id: 'user-123',
        role: 'rider',
        actorId: 'rider-456',
      });
    });

    it('enforces requireRole accurately', async () => {
      const miniApp = express();
      miniApp.get('/admin-only', authenticate, requireRole('admin'), (_req, res) => {
        res.json({ ok: true });
      });
      miniApp.use(errorHandler);

      const customerToken = signAccessToken({ sub: 'u1', role: 'customer', actorId: 'u1' });
      const adminToken = signAccessToken({ sub: 'a1', role: 'admin', actorId: 'a1' });

      const forbidden = await request(miniApp)
        .get('/admin-only')
        .set('Authorization', `Bearer ${customerToken}`);
      expect(forbidden.status).toBe(403);
      expect(forbidden.body.error.code).toBe('FORBIDDEN');

      const allowed = await request(miniApp)
        .get('/admin-only')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(allowed.status).toBe(200);
      expect(allowed.body).toEqual({ ok: true });
    });
  });

  describe('OpenAPI docs', () => {
    it('serves OpenAPI JSON with BearerAuth, auth routes, and eval hook', async () => {
      const app = createApp();
      const res = await request(app).get('/docs.json');

      expect(res.status).toBe(200);
      expect(res.body.components.securitySchemes.BearerAuth).toMatchObject({
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      });
      expect(Object.keys(res.body.paths)).toEqual(
        expect.arrayContaining([
          '/health',
          '/api/auth/register',
          '/api/auth/login',
          '/api/auth/me',
          '/api/eval/actors',
        ]),
      );
    });
  });
});
