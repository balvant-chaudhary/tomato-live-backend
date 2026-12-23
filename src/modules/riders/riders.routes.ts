import { Router } from 'express';
import { authenticate, requireRole } from '../../middleware/auth.js';
import { AppError } from '../../middleware/errorHandler.js';
import { validate } from '../../middleware/validate.js';
import {
  riderIdParamSchema,
  riderLocationBodySchema,
  type RiderLocationBody,
} from './riders.schemas.js';
import { listPendingRiderOffers, updateRiderLocation } from './riders.service.js';

export const ridersRouter = Router();

ridersRouter.use(authenticate);

ridersRouter.post(
  '/:id/location',
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamSchema, body: riderLocationBodySchema }),
  async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    if (req.user!.role === 'rider' && req.user!.actorId !== id) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only update their own location');
    }

    const body = req.validated?.body as RiderLocationBody;
    const result = await updateRiderLocation(id, body);
    res.status(200).json(result);
  },
);

ridersRouter.get(
  '/:id/offers',
  requireRole('rider', 'admin'),
  validate({ params: riderIdParamSchema }),
  async (req, res) => {
    const { id } = req.validated?.params as { id: string };
    if (req.user!.role === 'rider' && req.user!.actorId !== id) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only view their own offers');
    }

    const result = await listPendingRiderOffers(id);
    res.status(200).json(result);
  },
);
