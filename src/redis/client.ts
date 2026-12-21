import { Redis, type RedisOptions } from 'ioredis';
import { env } from '../config/env.js';

let normalClient: Redis | null = null;
let bullmqClient: Redis | null = null;
let publisherClient: Redis | null = null;
let subscriberClient: Redis | null = null;

function requireRedisUrl(): string {
  if (!env.REDIS_URL) {
    throw new Error('REDIS_URL is not configured.');
  }
  return env.REDIS_URL;
}

export function createRedisClient(name: string, options: RedisOptions = {}): Redis {
  const url = requireRedisUrl();
  const client = new Redis(url, {
    lazyConnect: true,
    ...options,
  });

  client.on('error', (err) => {
    console.error(`[redis:${name}] Connection error:`, err);
  });

  return client;
}

/**
 * Shared Redis client for standard commands (caching, GEO lookups, locks).
 */
export function getRedisClient(): Redis {
  if (!normalClient) {
    normalClient = createRedisClient('default', {
      maxRetriesPerRequest: 3,
    });
  }
  return normalClient;
}

/**
 * Shared Redis client configured for BullMQ queues and workers.
 * BullMQ requires `maxRetriesPerRequest: null` for blocking commands.
 */
export function getBullMqConnection(): Redis {
  if (!bullmqClient) {
    bullmqClient = createRedisClient('bullmq', {
      maxRetriesPerRequest: null,
      enableReadyCheck: false,
    });
  }
  return bullmqClient;
}

/**
 * Shared Redis client dedicated to Pub/Sub publishing.
 */
export function getRedisPublisher(): Redis {
  if (!publisherClient) {
    publisherClient = createRedisClient('publisher', {
      maxRetriesPerRequest: 3,
    });
  }
  return publisherClient;
}

/**
 * Shared Redis client dedicated to Pub/Sub subscriptions.
 * Subscribed connections cannot execute non-Pub/Sub commands.
 */
export function getRedisSubscriber(): Redis {
  if (!subscriberClient) {
    subscriberClient = createRedisClient('subscriber', {
      maxRetriesPerRequest: null,
    });
  }
  return subscriberClient;
}

export async function checkRedisHealth(): Promise<'ok' | 'unconfigured' | 'error'> {
  if (!env.REDIS_URL) {
    return 'unconfigured';
  }

  try {
    const client = getRedisClient();
    if (client.status === 'wait') {
      await client.connect();
    }
    const pong = await client.ping();
    return pong === 'PONG' ? 'ok' : 'error';
  } catch {
    return 'error';
  }
}

export async function closeRedisClients(): Promise<void> {
  const clients: Array<[string, Redis | null]> = [
    ['default', normalClient],
    ['bullmq', bullmqClient],
    ['publisher', publisherClient],
    ['subscriber', subscriberClient],
  ];

  normalClient = null;
  bullmqClient = null;
  publisherClient = null;
  subscriberClient = null;

  await Promise.all(
    clients.map(async ([name, client]) => {
      if (!client) return;
      if (client.status === 'wait' || client.status === 'end') {
        client.disconnect();
        return;
      }
      try {
        await client.quit();
      } catch (err) {
        console.error(`[redis:${name}] Failed to quit cleanly, disconnecting:`, err);
        client.disconnect();
      }
    }),
  );
}
