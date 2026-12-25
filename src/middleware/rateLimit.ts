import type { Request, RequestHandler } from 'express';
import { env } from '../config/env.js';
import { getRedisClient } from '../redis/client.js';
import { AppError } from './errorHandler.js';

export interface RateLimitOptions {
  keyPrefix: string;
  windowMs: number;
  max: number;
  keyGenerator?: (req: Request) => string;
}

interface MemoryBucket {
  count: number;
  expiresAtMs: number;
}

const memoryStore = new Map<string, MemoryBucket>();

export function resetRateLimitMemoryStore(): void {
  memoryStore.clear();
}

function defaultKeyGenerator(req: Request): string {
  if (req.user?.id) {
    return `user:${req.user.id}`;
  }
  return `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
}

export function ipKeyGenerator(req: Request): string {
  return `ip:${req.ip || req.socket.remoteAddress || 'unknown'}`;
}

function consumeMemoryBucket(
  key: string,
  windowMs: number,
  nowMs: number,
): { count: number; ttlMs: number } {
  if (memoryStore.size > 5_000) {
    for (const [entryKey, entry] of memoryStore.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        memoryStore.delete(entryKey);
      }
    }
  }

  const existing = memoryStore.get(key);
  if (!existing || existing.expiresAtMs <= nowMs) {
    const expiresAtMs = nowMs + windowMs;
    memoryStore.set(key, { count: 1, expiresAtMs });
    return { count: 1, ttlMs: windowMs };
  }

  existing.count += 1;
  return { count: existing.count, ttlMs: Math.max(0, existing.expiresAtMs - nowMs) };
}

async function consumeRedisBucket(
  key: string,
  windowMs: number,
): Promise<{ count: number; ttlMs: number }> {
  const client = getRedisClient();
  if (client.status === 'wait') {
    await client.connect();
  }

  const count = await client.incr(key);
  let ttlMs = windowMs;

  if (count === 1) {
    await client.pexpire(key, windowMs);
  } else if (typeof client.pttl === 'function') {
    const currentTtl = await client.pttl(key);
    if (currentTtl < 0) {
      await client.pexpire(key, windowMs);
    } else {
      ttlMs = currentTtl;
    }
  }

  return { count, ttlMs };
}

export function rateLimit(options: RateLimitOptions): RequestHandler {
  const keyFn = options.keyGenerator ?? defaultKeyGenerator;

  return async (req, res, next) => {
    if (env.DISABLE_RATE_LIMIT) {
      next();
      return;
    }

    const nowMs = Date.now();
    const key = `rl:${options.keyPrefix}:${keyFn(req)}`;

    let bucket: { count: number; ttlMs: number };
    if (!env.REDIS_URL) {
      bucket = consumeMemoryBucket(key, options.windowMs, nowMs);
    } else {
      try {
        bucket = await consumeRedisBucket(key, options.windowMs);
      } catch (err) {
        console.error(`[rateLimit:${options.keyPrefix}] Redis error, using memory fallback:`, err);
        bucket = consumeMemoryBucket(key, options.windowMs, nowMs);
      }
    }

    const remaining = Math.max(0, options.max - bucket.count);
    const resetEpochSeconds = Math.ceil((nowMs + Math.max(0, bucket.ttlMs)) / 1000);

    res.setHeader('X-RateLimit-Limit', String(options.max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(resetEpochSeconds));

    if (bucket.count > options.max) {
      const retryAfterSeconds = Math.max(1, Math.ceil(Math.max(0, bucket.ttlMs) / 1000));
      next(
        new AppError(
          429,
          'RATE_LIMIT_EXCEEDED',
          `Rate limit exceeded. Try again in ${retryAfterSeconds} seconds.`,
        ),
      );
      return;
    }

    next();
  };
}
