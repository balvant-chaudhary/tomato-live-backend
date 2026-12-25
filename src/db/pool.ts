import pg from 'pg';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { env } from '../config/env.js';

const { Pool } = pg;

let poolInstance: pg.Pool | null = null;

export function isLocalDatabaseHost(connectionString: string): boolean {
  try {
    const parsed = new URL(connectionString);
    const host = parsed.hostname.toLowerCase();
    return (
      host === '' ||
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

export function buildPoolConfig(connectionString: string): pg.PoolConfig {
  const config: pg.PoolConfig = {
    connectionString,
    max: env.DB_POOL_MAX,
    idleTimeoutMillis: 15_000,
    connectionTimeoutMillis: 10_000,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };

  if (!isLocalDatabaseHost(connectionString)) {
    try {
      const parsed = new URL(connectionString);
      const sslMode = parsed.searchParams.get('sslmode')?.toLowerCase();
      if (sslMode !== 'disable') {
        config.ssl = { rejectUnauthorized: false };
        if (parsed.searchParams.has('sslmode')) {
          parsed.searchParams.delete('sslmode');
          config.connectionString = parsed.toString();
        }
      }
    } catch {
      config.ssl = { rejectUnauthorized: false };
    }
  }

  return config;
}

export function getPool(): pg.Pool {
  if (!poolInstance) {
    if (!env.DATABASE_URL) {
      throw new Error('DATABASE_URL is not configured.');
    }

    poolInstance = new Pool(buildPoolConfig(env.DATABASE_URL));

    poolInstance.on('error', (err) => {
      console.error('[db:pool] Idle client error:', err.message);
    });
  }

  return poolInstance;
}

export async function query<T extends QueryResultRow = QueryResultRow>(
  text: string,
  params?: readonly unknown[],
): Promise<QueryResult<T>> {
  return getPool().query<T>(text, params ? [...params] : undefined);
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool().connect();
  let clientBroken = false;
  const onClientError = (err: Error): void => {
    clientBroken = true;
    console.error('[db:client] Active client error:', err.message);
  };
  client.on('error', onClientError);

  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      const message =
        rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
      console.error('[db:client] Transaction rollback failed:', message);
    }
    throw err;
  } finally {
    client.off('error', onClientError);
    client.release(clientBroken ? true : undefined);
  }
}

export async function checkDatabaseHealth(): Promise<'ok' | 'unconfigured' | 'error'> {
  if (!env.DATABASE_URL) {
    return 'unconfigured';
  }

  try {
    await query('SELECT 1');
    return 'ok';
  } catch {
    return 'error';
  }
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    await poolInstance.end();
    poolInstance = null;
  }
}
