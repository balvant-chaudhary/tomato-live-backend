import { z } from 'zod';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const ORDER_TRANSITION_TARGETS = [
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;
export type OrderTransitionTarget = (typeof ORDER_TRANSITION_TARGETS)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'FAILED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

const MAX_ORDER_TOTAL = 99_999_999.99;

export const orderItemInputSchema = z.object({
  item_id: z.string().trim().min(1).max(100).optional(),
  name: z.string().trim().min(1).max(200).optional(),
  quantity: z.number().int().min(1).max(1000).optional(),
  qty: z.number().int().min(1).max(1000).optional(),
  unit_price: z.number().finite().min(0).max(1_000_000).optional(),
  price: z.number().finite().min(0).max(1_000_000).optional(),
});

export interface NormalizedOrderItem {
  item_id?: string;
  name?: string;
  quantity: number;
  unit_price?: number;
}

export interface NormalizedCreateOrderInput {
  restaurant_id: string;
  items: NormalizedOrderItem[];
  total: number;
  dropoff: { lat: number; lng: number } | null;
}

function roundCurrency(value: number): number {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

export const createOrderSchema = z
  .object({
    restaurant_id: z.uuid(),
    items: z.array(orderItemInputSchema).max(200).optional(),
    total: z.number().finite().positive().max(MAX_ORDER_TOTAL).optional(),
    dropoff: z
      .object({
        lat: z.number().finite().min(-90).max(90),
        lng: z.number().finite().min(-180).max(180),
      })
      .optional(),
    dropoff_lat: z.number().finite().min(-90).max(90).optional(),
    dropoff_lng: z.number().finite().min(-180).max(180).optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.dropoff) {
      const hasLat = data.dropoff_lat !== undefined;
      const hasLng = data.dropoff_lng !== undefined;
      if (hasLat !== hasLng) {
        ctx.addIssue({
          code: 'custom',
          path: [hasLat ? 'dropoff_lng' : 'dropoff_lat'],
          message: 'dropoff_lat and dropoff_lng must both be provided together',
        });
      }
    }

    if (data.total === undefined) {
      if (!data.items || data.items.length === 0) {
        ctx.addIssue({
          code: 'custom',
          path: ['total'],
          message: 'Either total or items with prices must be provided',
        });
        return;
      }

      let computedTotal = 0;
      let missingPrice = false;

      for (const [index, item] of data.items.entries()) {
        const unitPrice = item.unit_price ?? item.price;
        if (unitPrice === undefined) {
          missingPrice = true;
          ctx.addIssue({
            code: 'custom',
            path: ['items', index, 'unit_price'],
            message: 'Item unit_price (or price) is required when total is omitted',
          });
          continue;
        }
        const quantity = item.quantity ?? item.qty ?? 1;
        computedTotal += quantity * unitPrice;
      }

      if (!missingPrice) {
        const rounded = roundCurrency(computedTotal);
        if (rounded <= 0 || rounded > MAX_ORDER_TOTAL) {
          ctx.addIssue({
            code: 'custom',
            path: ['total'],
            message: `Computed total must be greater than 0 and at most ${MAX_ORDER_TOTAL}`,
          });
        }
      }
    }
  })
  .transform((data): NormalizedCreateOrderInput => {
    const items: NormalizedOrderItem[] = (data.items ?? []).map((item) => {
      const unitPrice = item.unit_price ?? item.price;
      const normalized: NormalizedOrderItem = {
        quantity: item.quantity ?? item.qty ?? 1,
      };
      if (item.item_id !== undefined) normalized.item_id = item.item_id;
      if (item.name !== undefined) normalized.name = item.name;
      if (unitPrice !== undefined) normalized.unit_price = roundCurrency(unitPrice);
      return normalized;
    });

    const total =
      data.total !== undefined
        ? roundCurrency(data.total)
        : roundCurrency(
            items.reduce((sum, item) => sum + item.quantity * (item.unit_price ?? 0), 0),
          );

    const dropoff =
      data.dropoff ??
      (data.dropoff_lat !== undefined && data.dropoff_lng !== undefined
        ? { lat: data.dropoff_lat, lng: data.dropoff_lng }
        : null);

    return {
      restaurant_id: data.restaurant_id,
      items,
      total,
      dropoff,
    };
  });

export const orderIdParamSchema = z.object({
  id: z.uuid(),
});

export const updateOrderStatusSchema = z.object({
  status: z.enum(ORDER_TRANSITION_TARGETS),
});

export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
