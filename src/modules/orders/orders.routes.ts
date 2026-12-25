import { Router } from 'express';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import {
  createOrderSchema,
  orderIdParamSchema,
  updateOrderStatusSchema,
  type NormalizedCreateOrderInput,
  type UpdateOrderStatusInput,
} from './orders.schemas.js';
import { createOrder, getOrderById, transitionOrderStatus } from './orders.service.js';

const MAX_IDEMPOTENCY_KEY_LENGTH = 255;

const createOrderRateLimit = rateLimit({
  keyPrefix: 'orders:create',
  windowMs: 60_000,
  max: 120,
});

export const ordersRouter = Router();

ordersRouter.use(authenticate);

ordersRouter.post(
  '/',
  createOrderRateLimit,
  requireRole('customer', 'admin'),
  validate({ body: createOrderSchema }),
  async (req, res) => {
    const rawKey = req.header('idempotency-key');
    const idempotencyKey = rawKey?.trim();
    if (idempotencyKey && idempotencyKey.length > MAX_IDEMPOTENCY_KEY_LENGTH) {
      throw new AppError(
        400,
        'VALIDATION_ERROR',
        `Idempotency-Key header must not exceed ${MAX_IDEMPOTENCY_KEY_LENGTH} characters`,
      );
    }

    const input = req.validated?.body as NormalizedCreateOrderInput;
    const result = await createOrder(input, req.user!, idempotencyKey || undefined);
    res.status(result.statusCode).json(result.body);
  },
);

ordersRouter.get(
  '/:id',
  validate({ params: orderIdParamSchema }),
  async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const order = await getOrderById(id, req.user!);
    res.status(200).json(order);
  },
);

ordersRouter.post(
  '/:id/status',
  validate({ params: orderIdParamSchema, body: updateOrderStatusSchema }),
  async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    const { status } = req.validated?.body as UpdateOrderStatusInput;
    const order = await transitionOrderStatus(id, status, req.user!);
    res.status(200).json(order);
  },
);
