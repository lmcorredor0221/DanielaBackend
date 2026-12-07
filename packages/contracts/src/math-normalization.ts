import { z } from 'zod';
import type { MathVerificationSpec } from './pedagogy.js';

/** Versioned per-item choice. Missing policy means a historical/legacy item. */
export const MathVerificationPolicySchema = z.object({
  version: z.literal(1),
  verificationMode: z.enum(['NONE', 'DETERMINISTIC']),
  normalizationMode: z.enum(['RULES_ONLY', 'LLM_ASSISTED'])
}).strict();

export type MathVerificationPolicy = z.infer<typeof MathVerificationPolicySchema>;

export const MathNumericAcceptanceSchema = z.object({
  absoluteTolerance: z.number().finite().min(0).max(1e12).optional(),
  relativeTolerance: z.number().finite().min(0).max(1).optional(),
  decimalPlaces: z.number().int().min(0).max(12).optional(),
  significantDigits: z.number().int().min(1).max(15).optional(),
  roundingMode: z.enum(['HALF_UP','HALF_EVEN','TOWARD_ZERO']).optional()
}).strict().superRefine((value,context)=>{
  if(!Object.keys(value).length) context.addIssue({code:z.ZodIssueCode.custom,message:'La aceptación numérica no puede estar vacía.'});
  if(value.decimalPlaces!=null&&value.significantDigits!=null)
    context.addIssue({code:z.ZodIssueCode.custom,path:['significantDigits'],message:'Elige decimales o cifras significativas, no ambos.'});
  const hasPrecision=value.decimalPlaces!=null||value.significantDigits!=null;
  if(hasPrecision&&!value.roundingMode)
    context.addIssue({code:z.ZodIssueCode.custom,path:['roundingMode'],message:'El redondeo explícito es obligatorio cuando se fija precisión.'});
  if(!hasPrecision&&value.roundingMode)
    context.addIssue({code:z.ZodIssueCode.custom,path:['roundingMode'],message:'Indica decimales o cifras significativas para aplicar el redondeo.'});
});

/** Strict private teacher reference consumed by the deterministic math engine. */
export const MathVerificationSpecSchema: z.ZodType<MathVerificationSpec> = z.object({
  kind: z.enum(['NUMERIC', 'EXPRESSION', 'DERIVATIVE', 'INTEGRAL', 'EQUATION', 'QUANTITY']),
  expectedExpression: z.string().min(1).max(2000).refine(value => !!value.trim(), 'La referencia no puede estar vacía.'),
  sourceExpression: z.string().max(2000).optional(),
  requireIntegrationConstant: z.boolean().optional(),
  numericAcceptance: MathNumericAcceptanceSchema.optional(),
  variable: z.string().regex(/^[a-df-z]$/i).optional(),
  excludedValues: z.array(z.string().trim().regex(/^[+-]?(?:\d+(?:[.,]\d+)?|\d+\s*\/\s*\d+(?:[.,]\d+)?)$/).max(200)).max(32).optional(),
  unit: z.string().min(1).max(32).optional()
}).strict().superRefine((value, context) => {
  if(value.numericAcceptance&&value.kind!=='NUMERIC')
    context.addIssue({code:z.ZodIssueCode.custom,path:['numericAcceptance'],message:'La tolerancia y precisión sólo aplican a referencias NUMERIC.'});
  if (value.kind === 'DERIVATIVE' && !value.sourceExpression?.trim()) {
    context.addIssue({ code: z.ZodIssueCode.custom, path: ['sourceExpression'], message: 'DERIVATIVE requiere sourceExpression.' });
  }
  if(value.kind==='EQUATION'&&value.unit)
    context.addIssue({code:z.ZodIssueCode.custom,path:['unit'],message:'EQUATION no admite una unidad.'});
  if(value.kind!=='QUANTITY'&&value.unit)
    context.addIssue({code:z.ZodIssueCode.custom,path:['unit'],message:'La unidad sólo aplica a referencias QUANTITY.'});
  if(value.kind==='QUANTITY'&&!value.unit)
    context.addIssue({code:z.ZodIssueCode.custom,path:['unit'],message:'QUANTITY requiere la unidad objetivo.'});
  if(value.kind==='QUANTITY'&&(value.variable||value.excludedValues?.length||value.sourceExpression||value.requireIntegrationConstant))
    context.addIssue({code:z.ZodIssueCode.custom,message:'QUANTITY sólo admite magnitud y unidad.'});
  if(value.kind!=='EQUATION'&&value.excludedValues?.length)
    context.addIssue({code:z.ZodIssueCode.custom,path:['excludedValues'],message:'Las restricciones explícitas sólo aplican a EQUATION.'});
  if(value.kind!=='EQUATION'&&value.variable)
    context.addIssue({code:z.ZodIssueCode.custom,path:['variable'],message:'La variable configurable sólo aplica a EQUATION.'});
});

export type MathVerificationSpecInput = z.input<typeof MathVerificationSpecSchema>;
