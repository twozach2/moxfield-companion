import { z } from 'zod';

export const desktopConnectionSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('starting') }),
  z.strictObject({ status: z.literal('failed'), message: z.string().min(1) }),
  z.strictObject({
    status: z.literal('ready'),
    port: z.number().int().min(1).max(65535),
    token: z.string().min(32),
    origin: z.string().min(1),
  }),
]);

export const desktopHealthSchema = z.strictObject({
  ok: z.literal(true),
  sqliteVersion: z.string().regex(/^\d+\.\d+\.\d+$/),
});
