import { z } from 'zod';

const dayMs = 24 * 60 * 60 * 1000;
const operationsQuery = z.object({
  tenantId: z.string().trim().min(1).max(64).optional(),
  from: z.coerce.number().int().positive().max(8_640_000_000_000_000).optional(),
  to: z.coerce.number().int().positive().max(8_640_000_000_000_000).optional()
}).strict().superRefine((value, ctx) => {
  if ((value.from === undefined) !== (value.to === undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: 'El intervalo requiere inicio y fin.' });
  }
  if (value.from !== undefined && value.to !== undefined) {
    if (value.from >= value.to) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['to'], message: 'La fecha final debe ser posterior a la inicial.' });
    if (value.to - value.from > 93 * dayMs) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['from'], message: 'El rango máximo es de 93 días.' });
  }
});

export const PlatformOperationsQuerySchema = { query: operationsQuery };
export type PlatformOperationsQueryInput = z.infer<typeof operationsQuery>;
