import { z } from 'zod';

export const riderIdParamSchema = z.object({
  id: z.uuid(),
});

export const riderOfferParamsSchema = z.object({
  id: z.uuid(),
  offerId: z.uuid(),
});

export const riderLocationBodySchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  heading: z.number().finite().min(0).max(360).optional(),
  speed_kmh: z.number().finite().min(0).max(200).optional(),
});

export type RiderLocationBody = z.infer<typeof riderLocationBodySchema>;
