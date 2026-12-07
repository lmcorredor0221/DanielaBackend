import { z } from 'zod';

const tenantParams = z.object({ tenantId: z.string().trim().min(1).max(64) }).strict();
const periodParams = tenantParams.extend({ periodId: z.string().trim().min(1).max(64) }).strict();
const idempotencyKey = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_.:-]+$/);
const positiveEpoch = z.number().int().positive().max(8_640_000_000_000_000);
const currency = z.string().regex(/^[A-Z]{3}$/);
const reason = z.string().trim().min(3).max(500);
const nonnegativeMoney = z.number().nonnegative().max(999_999_999_999.9999).refine(value => Number.isInteger(value * 10_000), 'Usa como máximo cuatro decimales.');

export const PlatformLicensePeriodListSchema = { params: tenantParams };

export const PlatformLicensePeriodCreateSchema = {
  params: tenantParams,
  body: z.object({
    idempotencyKey,
    name: z.string().trim().min(2).max(120),
    academicPeriodId: z.string().trim().min(1).max(64).optional(),
    timezone: z.string().trim().min(1).max(64),
    startAt: positiveEpoch,
    endAt: positiveEpoch,
    contractReference: z.string().trim().max(128).optional()
  }).strict().refine(value => value.endAt > value.startAt, { path: ['endAt'], message: 'La fecha final debe ser posterior a la inicial.' })
};

const terms = z.object({
  capacity: z.number().int().positive().max(100_000_000),
  unitPrice: nonnegativeMoney.optional(),
  contractTotal: nonnegativeMoney.optional(),
  currency: currency.optional(),
  taxBasis: z.enum(['INCLUDED', 'EXCLUDED', 'NOT_APPLICABLE']).default('NOT_APPLICABLE'),
  effectiveAt: positiveEpoch,
  reason
}).strict();
const refinedTerms = <T extends z.ZodObject<any>>(schema: T) => schema.superRefine((value: z.infer<T>, ctx) => {
  if ((value.unitPrice !== undefined || value.contractTotal !== undefined) && !value.currency) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['currency'], message: 'Indica la moneda cuando registres un valor económico.' });
  }
});

export const PlatformLicensePeriodConfirmSchema = {
  params: periodParams,
  body: refinedTerms(terms.extend({ expectedVersion: z.literal(0), idempotencyKey }).strict())
};

export const PlatformLicensePeriodAmendSchema = {
  params: periodParams,
  body: refinedTerms(terms.extend({ expectedVersion: z.number().int().positive(), idempotencyKey }).strict())
};

export const PlatformLicensePeriodTransitionSchema = {
  params: periodParams,
  body: z.object({ expectedVersion: z.number().int().nonnegative(), reason, idempotencyKey }).strict()
};

export const PlatformPeriodCostCreateSchema = {
  params: periodParams,
  body: z.object({
    idempotencyKey,
    category: z.enum(['INFRASTRUCTURE', 'SUPPORT', 'OTHER', 'AI_RECONCILED']),
    amount: nonnegativeMoney.refine(value => value > 0, 'El costo debe ser mayor que cero.'),
    currency,
    serviceFrom: positiveEpoch,
    serviceTo: positiveEpoch,
    sourceType: z.enum(['MANUAL', 'DOCUMENT', 'IMPORT', 'INVOICE']),
    sourceReference: z.string().trim().min(1).max(160),
    allocationMethod: z.enum(['DIRECT', 'SHARED', 'NOT_APPLICABLE']),
    coverageReference: z.string().trim().max(160).optional(),
    note: z.string().trim().max(1000).optional()
  }).strict().refine(value => value.serviceTo > value.serviceFrom, { path: ['serviceTo'], message: 'El fin del servicio debe ser posterior al inicio.' })
    .refine(value => value.category !== 'AI_RECONCILED' || Boolean(value.coverageReference), {
      path: ['coverageReference'], message: 'Un costo de IA requiere la referencia de conciliación para evitar doble conteo.'
    })
};

export const PlatformPeriodCostReverseSchema = {
  params: periodParams.extend({ costId: z.string().trim().min(1).max(64) }).strict(),
  body: z.object({ idempotencyKey, reason }).strict()
};
