import { z } from 'zod';
import { BOARD_ORDER } from '@moxfield-companion/domain';

export const visibilitySchema = z.enum(['public', 'unlisted', 'private', 'unknown']);
export const finishSchema = z.enum(['nonfoil', 'foil', 'etched', 'unknown']);
export const boardSchema = z.enum(BOARD_ORDER);

export const cardSlotSchema = z.object({
  board: boardSchema,
  quantity: z.number().int().positive(),
  rawName: z.string().min(1),
  canonicalName: z.string().min(1).nullable(),
  oracleId: z.string().min(1).nullable(),
  printingId: z.string().min(1).nullable(),
  sourceCardId: z.string().min(1).nullable(),
  setCode: z.string().min(1).nullable(),
  collectorNumber: z.string().min(1).nullable(),
  finish: finishSchema,
  language: z.string().min(1).nullable(),
  tags: z.array(z.string().min(1)),
});

export const normalizedDeckSchema = z.object({
  source: z.string().min(1),
  externalId: z.string().min(1),
  name: z.string().min(1),
  format: z.string().min(1).nullable(),
  visibility: visibilitySchema,
  sourceUpdatedAt: z.iso.datetime({ offset: true }).nullable(),
  observedAt: z.iso.datetime({ offset: true }),
  declaredBracket: z.number().int().min(1).max(5).nullable(),
  sourceBracketEstimate: z.number().int().min(1).max(5).nullable(),
  slots: z.array(cardSlotSchema),
  warnings: z.array(z.string()),
});

export type CardSlot = z.infer<typeof cardSlotSchema>;
export type NormalizedDeckDto = z.infer<typeof normalizedDeckSchema>;
