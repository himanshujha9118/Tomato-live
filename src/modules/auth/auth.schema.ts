import { Role } from '@prisma/client';
import { z } from 'zod';

export const registerSchema = z
  .object({
    email: z.string().email(),
    password: z.string().min(6).max(128),
    name: z.string().min(1).max(120),
    role: z.nativeEnum(Role).default(Role.CUSTOMER),
    restaurant: z
      .object({
        name: z.string().min(1).max(120),
        address: z.string().min(1).max(255).optional(),
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
        avgPrepMinutes: z.number().int().min(1).max(180).optional(),
      })
      .optional(),
    rider: z
      .object({
        capacity: z.number().int().min(1).max(10).optional(),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === Role.RESTAURANT && !data.restaurant) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['restaurant'],
        message: 'Restaurant profile (name, latitude, longitude) is required for RESTAURANT role',
      });
    }
  });

export const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
