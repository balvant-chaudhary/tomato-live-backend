import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { buildPoolConfig, isLocalDatabaseHost } from '../src/db/pool.js';

describe('database SSL configuration', () => {
  it('identifies localhost connection strings as local', () => {
    expect(isLocalDatabaseHost('postgres://user:pass@localhost:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://user:pass@127.0.0.1:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://user:pass@[::1]:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://postgres.ref:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres')).toBe(false);
  });

  it('leaves local Postgres without ssl config and sets bounded keep-alive pool defaults', () => {
    const config = buildPoolConfig('postgresql://postgres:postgres@localhost:5432/tomato_live');
    expect(config.ssl).toBeUndefined();
    expect(config.max).toBe(10);
    expect(config.idleTimeoutMillis).toBe(15_000);
    expect(config.connectionTimeoutMillis).toBe(10_000);
    expect(config.keepAlive).toBe(true);
    expect(config.keepAliveInitialDelayMillis).toBe(10_000);
  });

  it('enables rejectUnauthorized: false for remote hosts and strips sslmode=require', () => {
    const config = buildPoolConfig(
      'postgresql://postgres.ref:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres?sslmode=require',
    );
    expect(config.ssl).toEqual({ rejectUnauthorized: false });
    expect(config.connectionString).not.toContain('sslmode=');
  });

  it('respects explicit sslmode=disable on remote hosts', () => {
    const config = buildPoolConfig('postgresql://user:pass@db.internal:5432/tomato?sslmode=disable');
    expect(config.ssl).toBeUndefined();
  });

  it('survives active client ECONNRESET, preserves original error on failed ROLLBACK, and releases with destroy=true', async () => {
    vi.resetModules();

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const releaseSpy = vi.fn();
    const fakeClient = Object.assign(new EventEmitter(), {
      query: vi.fn(async (sql: string) => {
        if (sql === 'ROLLBACK') {
          throw new Error('Connection terminated unexpectedly');
        }
        return { rows: [] };
      }),
      release: releaseSpy,
    });

    vi.doMock('../src/config/env.js', () => ({
      env: {
        NODE_ENV: 'test',
        PORT: 4000,
        DB_POOL_MAX: 10,
        DATABASE_URL: 'postgresql://postgres:postgres@localhost:5432/tomato_live',
        REDIS_URL: '',
        JWT_SECRET: 'test_secret',
        WEBHOOK_SECRET: 'test_webhook',
        ENABLE_EVAL_HOOKS: true,
        DISABLE_RATE_LIMIT: false,
        GEMINI_API_KEY: '',
        GEMINI_MODEL: 'gemini-3.5-flash-lite',
      },
    }));

    vi.doMock('pg', () => {
      class MockPool extends EventEmitter {
        connect = vi.fn(async () => fakeClient);
        end = vi.fn(async () => undefined);
        query = vi.fn(async () => ({ rows: [] }));
        constructor(_config: unknown) {
          super();
        }
      }
      return {
        default: { Pool: MockPool },
        Pool: MockPool,
      };
    });

    try {
      const poolMod = await import('../src/db/pool.js');
      const originalErr = new Error('read ECONNRESET');

      await expect(
        poolMod.withTransaction(async (client) => {
          fakeClient.emit('error', originalErr);
          await client.query('SELECT 1');
          throw originalErr;
        }),
      ).rejects.toThrow('read ECONNRESET');

      expect(releaseSpy).toHaveBeenCalledTimes(1);
      expect(releaseSpy).toHaveBeenCalledWith(true);
      expect(fakeClient.listenerCount('error')).toBe(0);
      expect(errorSpy).toHaveBeenCalledWith('[db:client] Active client error:', 'read ECONNRESET');
      await poolMod.closePool();
    } finally {
      errorSpy.mockRestore();
      vi.doUnmock('../src/config/env.js');
      vi.doUnmock('pg');
    }
  });
});
