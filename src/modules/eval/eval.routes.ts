import { Router, type RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../middleware/errorHandler.js';
import { validate } from '../../middleware/validate.js';
import { evalActorsSchema, type EvalActorsInput } from './eval.schemas.js';
import { createEvalActors } from './eval.service.js';

const requireEvalHooksEnabled: RequestHandler = (_req, _res, next) => {
  if (!env.ENABLE_EVAL_HOOKS) {
    next(new AppError(403, 'EVAL_HOOKS_DISABLED', 'Evaluation hooks are disabled'));
    return;
  }
  next();
};

export const evalRouter = Router();

evalRouter.use(requireEvalHooksEnabled);

evalRouter.post('/actors', validate({ body: evalActorsSchema }), async (req, res) => {
  const input = req.validated?.body as EvalActorsInput;
  const result = await createEvalActors(input);
  res.status(201).json(result);
});
