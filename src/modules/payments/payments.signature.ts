import crypto from 'node:crypto';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errorHandler.js';

export const MAX_WEBHOOK_TIMESTAMP_DRIFT_SECONDS = 300;

const SIGNATURE_HEADER_PATTERN = /^t=(\d+),\s*v1=([0-9a-fA-F]{64})$/;

export interface ParsedWebhookSignature {
  timestamp: number;
  signature: string;
}

export function computeWebhookSignature(
  timestamp: number,
  rawBodyUtf8: string,
  secret: string = env.WEBHOOK_SECRET,
): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${timestamp}.${rawBodyUtf8}`, 'utf8')
    .digest('hex');
}

export function parseSignatureHeader(header: string | undefined): ParsedWebhookSignature {
  if (!header) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Missing X-Signature header');
  }

  const match = SIGNATURE_HEADER_PATTERN.exec(header.trim());
  if (!match) {
    throw new AppError(
      401,
      'INVALID_WEBHOOK_SIGNATURE',
      'Malformed X-Signature header; expected t=<unix seconds>,v1=<hex>',
    );
  }

  const timestamp = Number(match[1]);
  const signature = match[2]!;

  if (!Number.isSafeInteger(timestamp)) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Invalid webhook signature timestamp');
  }

  return { timestamp, signature };
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBodyUtf8: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): ParsedWebhookSignature {
  const parsed = parseSignatureHeader(header);

  if (Math.abs(nowSeconds - parsed.timestamp) > MAX_WEBHOOK_TIMESTAMP_DRIFT_SECONDS) {
    throw new AppError(
      401,
      'WEBHOOK_TIMESTAMP_EXPIRED',
      'Webhook timestamp is outside the allowed 300-second replay window',
    );
  }

  const expectedHex = computeWebhookSignature(parsed.timestamp, rawBodyUtf8, env.WEBHOOK_SECRET);
  const expectedBuffer = Buffer.from(expectedHex, 'hex');
  const providedBuffer = Buffer.from(parsed.signature.toLowerCase(), 'hex');

  if (
    expectedBuffer.length !== providedBuffer.length ||
    !crypto.timingSafeEqual(expectedBuffer, providedBuffer)
  ) {
    throw new AppError(401, 'INVALID_WEBHOOK_SIGNATURE', 'Webhook signature verification failed');
  }

  return parsed;
}
