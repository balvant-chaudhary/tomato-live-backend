import { z } from 'zod';

export const askSupportSchema = z.preprocess(
  (raw) => {
    if (typeof raw !== 'object' || raw === null) {
      return raw;
    }
    const obj = raw as Record<string, unknown>;
    return {
      order_id: obj.order_id ?? obj.orderId,
      question: obj.question ?? obj.message,
    };
  },
  z.object({
    order_id: z.uuid(),
    question: z.string().trim().min(1).max(1000),
  }),
);

export type AskSupportInput = z.infer<typeof askSupportSchema>;
