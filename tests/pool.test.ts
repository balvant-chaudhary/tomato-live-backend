import { describe, expect, it } from 'vitest';
import { buildPoolConfig, isLocalDatabaseHost } from '../src/db/pool.js';

describe('database SSL configuration', () => {
  it('identifies localhost connection strings as local', () => {
    expect(isLocalDatabaseHost('postgres://user:pass@localhost:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://user:pass@127.0.0.1:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://user:pass@[::1]:5432/tomato')).toBe(true);
    expect(isLocalDatabaseHost('postgresql://postgres.ref:pass@aws-0-ap-south-1.pooler.supabase.com:6543/postgres')).toBe(false);
  });

  it('leaves local Postgres without ssl config', () => {
    const config = buildPoolConfig('postgresql://postgres:postgres@localhost:5432/tomato_live');
    expect(config.ssl).toBeUndefined();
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
});
