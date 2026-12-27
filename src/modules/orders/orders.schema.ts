import { OrderStatus } from '@prisma/client';
import { z } from 'zod';

export const orderItemInputSchema = z.object({
  name: z.string().min(1).max(120),
  quantity: z.number().int().positive().max(100),
  unitPrice: z.number().nonnegative().max(100000),
});

export const createOrderSchema = z
  .object({
    restaurantId: z.string().min(1),
    items: z.array(orderItemInputSchema).min(1).optional(),
    total: z.number().positive().max(1000000).optional(),
    deliveryAddress: z.string().min(1).max(255).optional(),
    deliveryLatitude: z.number().min(-90).max(90).optional(),
    deliveryLongitude: z.number().min(-180).max(180).optional(),
    deliveryLocation: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
      })
      .optional(),
  })
  .superRefine((data, ctx) => {
    if (!data.items && data.total === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['items'],
        message: 'Either items or total must be provided',
      });
    }
    if (data.items && data.total !== undefined) {
      const computed = data.items.reduce((acc, item) => acc + item.quantity * item.unitPrice, 0);
      if (Math.abs(computed - data.total) > 0.01) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['total'],
          message: `Provided total (${data.total}) does not match item sum (${computed})`,
        });
      }
    }
  });

export const updateOrderStatusSchema = z.object({
  status: z.nativeEnum(OrderStatus),
  reason: z.string().max(300).optional(),
});

export type CreateOrderInput = z.infer<typeof createOrderSchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusSchema>;
