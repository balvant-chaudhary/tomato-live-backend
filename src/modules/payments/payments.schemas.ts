import { z } from 'zod';

export const paymentWebhookPayloadSchema = z.object({
  id: z.string().trim().min(1),
  type: z.string().trim().min(1),
  data: z.object({
    order_id: z.uuid(),
    amount: z.number().finite().positive(),
  }),
});

export type PaymentWebhookPayload = z.infer<typeof paymentWebhookPayloadSchema>;
