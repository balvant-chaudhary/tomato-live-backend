import { createApp } from './app.js';
import { env } from './config/env.js';
import { closePool } from './db/pool.js';
import {
  closeDispatchQueueAndWorker,
  startDispatchWorker,
} from './modules/dispatch/dispatch.queue.js';
import { resetTrackingPubSub } from './modules/tracking/tracking.pubsub.js';
import { closeRedisClients } from './redis/client.js';

const app = createApp();

if (env.REDIS_URL && env.NODE_ENV !== 'test') {
  startDispatchWorker();
  console.log('[server] BullMQ dispatch worker started (concurrency: 5)');
}

const server = app.listen(env.PORT, '0.0.0.0', () => {
  console.log(`[server] Tomato Live backend listening on 0.0.0.0:${env.PORT} (${env.NODE_ENV})`);
});

let isShuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (isShuttingDown) return;
  isShuttingDown = true;

  console.log(`[server] Received ${signal}, shutting down gracefully...`);

  await new Promise<void>((resolve) => {
    server.close((err) => {
      if (err) {
        console.error('[server] Error closing HTTP server:', err);
      }
      resolve();
    });
  });

  // Close BullMQ worker & queue and tracking Pub/Sub listeners before closing pools.
  await closeDispatchQueueAndWorker();
  await resetTrackingPubSub();
  await Promise.allSettled([closePool(), closeRedisClients()]);
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
