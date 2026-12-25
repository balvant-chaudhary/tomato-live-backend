import { Router } from 'express';
import { authenticate } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rateLimit.js';
import { validate } from '../../middleware/validate.js';
import { askSupportSchema, type AskSupportInput } from './support.schemas.js';
import { askSupport } from './support.service.js';

const supportAskRateLimit = rateLimit({
  keyPrefix: 'support:ask',
  windowMs: 60_000,
  max: 20,
});

export const supportRouter = Router();

supportRouter.use(authenticate);

supportRouter.post('/ask', supportAskRateLimit, validate({ body: askSupportSchema }), async (req, res) => {
  const { order_id, question } = req.validated?.body as AskSupportInput;
  const result = await askSupport(order_id, question, req.user!);
  res.status(200).json(result);
});
