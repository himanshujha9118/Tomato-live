import { z } from 'zod';

export const updateLocationSchema = z
  .object({
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .transform((val, ctx) => {
    const latitude = val.latitude ?? val.lat;
    const longitude = val.longitude ?? val.lng;
    if (latitude === undefined || longitude === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Both latitude (or lat) and longitude (or lng) are required',
      });
      return z.NEVER;
    }
    return { latitude, longitude };
  });

export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
