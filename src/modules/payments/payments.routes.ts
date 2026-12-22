import express, { Router } from 'express';
import { AppError } from '../../middleware/errorHandler.js';
import { paymentWebhookPayloadSchema } from './payments.schemas.js';
import { processPaymentWebhook } from './payments.service.js';
import { verifyWebhookSignature } from './payments.signature.js';

export const paymentsRouter = Router();

paymentsRouter.post(
  '/webhook',
  express.raw({ type: '*/*', limit: '1mb' }),
  async (req, res) => {
    const rawBodyUtf8 = Buffer.isBuffer(req.body)
      ? req.body.toString('utf8')
      : typeof req.body === 'string'
        ? req.body
        : '';

    verifyWebhookSignature(req.header('x-signature'), rawBodyUtf8);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBodyUtf8);
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Malformed JSON webhook payload');
    }

    const validated = paymentWebhookPayloadSchema.safeParse(parsedJson);
    if (!validated.success) {
      const details = validated.error.issues.map((issue) => ({
        source: 'body',
        path: issue.path.join('.'),
        message: issue.message,
        code: issue.code,
      }));
      throw new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
    }

    const result = await processPaymentWebhook(validated.data);
    res.status(200).json(result);
  },
);
