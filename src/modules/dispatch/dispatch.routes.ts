import { Router } from 'express';
import { z } from 'zod';
import { authenticate } from '../../middleware/auth.js';
import { validate } from '../../middleware/validate.js';
import { calculateZoneSurge } from './dispatch.surge.js';

const surgeQuerySchema = z.object({
  lat: z.coerce.number().finite().min(-90).max(90),
  lng: z.coerce.number().finite().min(-180).max(180),
});

export const dispatchRouter = Router();

dispatchRouter.use(authenticate);

dispatchRouter.get('/surge', validate({ query: surgeQuerySchema }), async (req, res) => {
  const { lat, lng } = req.validated?.query as z.infer<typeof surgeQuerySchema>;
  const result = await calculateZoneSurge(lat, lng);
  res.status(200).json(result);
});
