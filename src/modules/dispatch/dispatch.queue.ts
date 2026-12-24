import { Queue, Worker, type ConnectionOptions, type Job } from 'bullmq';
import { env } from '../../config/env.js';
import { processDispatchOrder, processExpireOffer } from './dispatch.service.js';

export const DISPATCH_QUEUE_NAME = 'tomato-dispatch';
export const DISPATCH_ORDER_JOB = 'dispatch-order';
export const EXPIRE_OFFER_JOB = 'expire-offer';
export const DEFAULT_OFFER_EXPIRY_DELAY_MS = 30_000;

export interface DispatchOrderJobData {
  orderId: string;
  attempt: number;
  cascadeKey?: string;
}

export interface ExpireOfferJobData {
  offerId: string;
  orderId: string;
}

export type DispatchJobData = DispatchOrderJobData | ExpireOfferJobData;

export function dispatchOrderJobId(
  orderId: string,
  attempt: number,
  cascadeKey = 'init',
): string {
  return `dispatch-${orderId}-${cascadeKey}-attempt-${attempt}`;
}

export function expireOfferJobId(offerId: string): string {
  return `expire-offer-${offerId}`;
}

export function buildBullMqConnectionOptions(redisUrl: string): ConnectionOptions {
  const parsed = new URL(redisUrl);
  const port = parsed.port ? Number(parsed.port) : 6379;
  const dbSegment = parsed.pathname.replace(/^\//, '');
  const db = dbSegment ? Number(dbSegment) : undefined;

  const options: ConnectionOptions = {
    host: parsed.hostname,
    port: Number.isFinite(port) ? port : 6379,
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  };

  if (parsed.username) {
    options.username = decodeURIComponent(parsed.username);
  }
  if (parsed.password) {
    options.password = decodeURIComponent(parsed.password);
  }
  if (db !== undefined && Number.isInteger(db) && db >= 0) {
    options.db = db;
  }
  if (parsed.protocol === 'rediss:') {
    options.tls = {};
  }

  return options;
}

let queueInstance: Queue<DispatchJobData, void, string> | null = null;
let workerInstance: Worker<DispatchJobData, void, string> | null = null;

function requireRedisUrl(): string {
  if (!env.REDIS_URL) {
    throw new Error('REDIS_URL is not configured.');
  }
  return env.REDIS_URL;
}

export function getDispatchQueue(): Queue<DispatchJobData, void, string> {
  if (!queueInstance) {
    const queue = new Queue<DispatchJobData, void, string>(DISPATCH_QUEUE_NAME, {
      connection: buildBullMqConnectionOptions(requireRedisUrl()),
      defaultJobOptions: {
        removeOnComplete: { count: 1000 },
        removeOnFail: { count: 1000 },
      },
    });

    queue.on('error', (err) => {
      console.error('[dispatch:queue] Queue error:', err);
    });

    queueInstance = queue;
  }

  return queueInstance;
}

export async function enqueueDispatchOrder(
  orderId: string,
  attempt = 1,
  delayMs = 0,
  cascadeKey = 'init',
): Promise<void> {
  const resolvedCascadeKey = cascadeKey || 'init';
  const queue = getDispatchQueue();
  await queue.add(
    DISPATCH_ORDER_JOB,
    { orderId, attempt, cascadeKey: resolvedCascadeKey },
    {
      jobId: dispatchOrderJobId(orderId, attempt, resolvedCascadeKey),
      ...(delayMs > 0 ? { delay: delayMs } : {}),
    },
  );
}

export async function enqueueExpireOffer(
  offerId: string,
  orderId: string,
  delayMs = DEFAULT_OFFER_EXPIRY_DELAY_MS,
): Promise<void> {
  const queue = getDispatchQueue();
  await queue.add(
    EXPIRE_OFFER_JOB,
    { offerId, orderId },
    {
      jobId: expireOfferJobId(offerId),
      delay: delayMs,
    },
  );
}

export async function cancelExpireOfferJob(offerId: string): Promise<void> {
  if (!env.REDIS_URL) {
    return;
  }

  const queue = getDispatchQueue();
  const job = await queue.getJob(expireOfferJobId(offerId));
  if (!job) {
    return;
  }

  try {
    await job.remove();
  } catch (err) {
    console.warn(`[dispatch:queue] Could not remove expire-offer job for ${offerId}:`, err);
  }
}

async function handleDispatchJob(job: Job<DispatchJobData, void, string>): Promise<void> {
  if (job.name === DISPATCH_ORDER_JOB) {
    const data = job.data as DispatchOrderJobData;
    await processDispatchOrder(data.orderId, data.attempt, data.cascadeKey);
    return;
  }

  if (job.name === EXPIRE_OFFER_JOB) {
    const data = job.data as ExpireOfferJobData;
    await processExpireOffer(data.offerId);
    return;
  }

  console.warn(`[dispatch:worker] Unknown job name received: ${job.name}`);
}

export function startDispatchWorker(): Worker<DispatchJobData, void, string> {
  if (workerInstance) {
    return workerInstance;
  }

  const worker = new Worker<DispatchJobData, void, string>(
    DISPATCH_QUEUE_NAME,
    handleDispatchJob,
    {
      connection: buildBullMqConnectionOptions(requireRedisUrl()),
      concurrency: 10,
    },
  );

  worker.on('failed', (job, err) => {
    console.error(`[dispatch:worker] Job ${job?.id ?? 'unknown'} (${job?.name ?? 'unknown'}) failed:`, err);
  });

  worker.on('error', (err) => {
    console.error('[dispatch:worker] Worker error:', err);
  });

  workerInstance = worker;
  return worker;
}

export async function closeDispatchQueueAndWorker(): Promise<void> {
  const worker = workerInstance;
  const queue = queueInstance;
  workerInstance = null;
  queueInstance = null;

  if (worker) {
    try {
      await worker.close();
    } catch (err) {
      console.error('[dispatch:worker] Error closing worker:', err);
    }
  }

  if (queue) {
    try {
      await queue.close();
    } catch (err) {
      console.error('[dispatch:queue] Error closing queue:', err);
    }
  }
}
