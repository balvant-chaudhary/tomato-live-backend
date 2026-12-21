import { z } from 'zod';
import { USER_ROLES } from '../../middleware/auth.js';

export const registerSchema = z
  .object({
    email: z.email().trim().toLowerCase(),
    password: z.string().min(6).max(128),
    name: z.string().trim().min(1).max(200),
    role: z.enum(USER_ROLES),
    lat: z.number().finite().min(-90).max(90).optional(),
    lng: z.number().finite().min(-180).max(180).optional(),
    capacity: z.number().int().min(1).max(100).optional(),
  })
  .superRefine((data, ctx) => {
    const hasLat = data.lat !== undefined;
    const hasLng = data.lng !== undefined;

    if (data.role === 'restaurant') {
      if (!hasLat) {
        ctx.addIssue({
          code: 'custom',
          path: ['lat'],
          message: 'lat is required when registering a restaurant',
        });
      }
      if (!hasLng) {
        ctx.addIssue({
          code: 'custom',
          path: ['lng'],
          message: 'lng is required when registering a restaurant',
        });
      }
    } else if (hasLat !== hasLng) {
      ctx.addIssue({
        code: 'custom',
        path: [hasLat ? 'lng' : 'lat'],
        message: 'lat and lng must both be provided together',
      });
    }
  });

export const loginSchema = z.object({
  email: z.email().trim().toLowerCase(),
  password: z.string().min(1).max(128),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
