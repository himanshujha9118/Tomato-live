import { z } from 'zod';

export const paymentWebhookSchema = z.object({
  id: z.string().min(1),
  type: z.enum(['payment.succeeded', 'payment.failed']),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().positive(),
    provider_reference: z.string().optional(),
  }),
});

export type PaymentWebhookInput = z.infer<typeof paymentWebhookSchema>;
