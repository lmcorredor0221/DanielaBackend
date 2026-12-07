import { z } from 'zod';

const features=['AUTHORING','AUTHORING_HELP','TUTORING','REMEDIATION','EVALUATION','TEACHER_TESTS','DOCUMENTS','PLATFORM_OPERATIONS','OTHER','UNCLASSIFIED'] as const;
const analyticsShape=z.object({
  tenantId:z.string().trim().min(1).max(64).optional(),
  from:z.coerce.number().int().positive().max(8_640_000_000_000_000).optional(),
  to:z.coerce.number().int().positive().max(8_640_000_000_000_000).optional(),
  timezone:z.string().trim().min(1).max(64).default('America/Bogota'),
  provider:z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9._-]+$/).optional(),
  model:z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  feature:z.enum(features).optional(),
  includeSimulated:z.enum(['true','false']).default('false').transform(v=>v==='true'),
  groupBy:z.enum(['TENANT','PROVIDER','MODEL','FEATURE','STAGE']).default('PROVIDER'),
  limit:z.coerce.number().int().min(1).max(100).default(50)
}).strict();
const analyticsQuery=analyticsShape.superRefine((value,ctx)=>{
  if(value.from!==undefined&&value.to!==undefined&&value.from>=value.to)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['to'],message:'La fecha final debe ser posterior a la inicial.'});
  if(value.from!==undefined&&value.to!==undefined&&value.to-value.from>366*24*60*60*1000)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['from'],message:'El rango máximo es de 366 días.'});
});
const analyticsExportQuery=analyticsShape.omit({groupBy:true,limit:true}).superRefine((value,ctx)=>{
  if(value.from!==undefined&&value.to!==undefined&&value.from>=value.to)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['to'],message:'La fecha final debe ser posterior a la inicial.'});
  if(value.from!==undefined&&value.to!==undefined&&value.to-value.from>366*24*60*60*1000)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['from'],message:'El rango máximo es de 366 días.'});
});

export const PlatformAnalyticsQuerySchema={query:analyticsQuery};
export const PlatformAnalyticsCallsQuerySchema=PlatformAnalyticsQuerySchema;
export const PlatformAnalyticsExportQuerySchema={query:analyticsExportQuery};
const comparisonPair=z.object({tenantId:z.string().trim().min(1).max(64),periodId:z.string().trim().min(1).max(64)}).strict();
const comparisonBody=z.object({
  pairs:z.array(comparisonPair).min(2).max(10),
  mode:z.enum(['FULL_PERIOD','CALENDAR','FIRST_N_DAYS']),
  from:z.number().int().positive().max(8_640_000_000_000_000).optional(),
  to:z.number().int().positive().max(8_640_000_000_000_000).optional(),
  firstDays:z.number().int().min(1).max(366).optional(),
  provider:z.string().trim().min(1).max(32).regex(/^[A-Za-z0-9._-]+$/).optional(),
  model:z.string().trim().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/).optional(),
  feature:z.enum(features).optional(),
  includeSimulated:z.boolean().default(false)
}).strict().superRefine((value,ctx)=>{
  const pairs=value.pairs.map(pair=>`${pair.tenantId}\u0000${pair.periodId}`);
  if(new Set(pairs).size!==pairs.length)ctx.addIssue({code:z.ZodIssueCode.custom,path:['pairs'],message:'No repitas una institución y período.'});
  if(value.mode==='CALENDAR'){
    if(value.from===undefined||value.to===undefined||value.from>=value.to||value.to-value.from>366*24*60*60*1000)
      ctx.addIssue({code:z.ZodIssueCode.custom,path:['from'],message:'El intervalo común requiere fechas válidas de hasta 366 días.'});
  } else if(value.from!==undefined||value.to!==undefined) {
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['from'],message:'Las fechas solo se usan en el modo calendario.'});
  }
  if(value.mode==='FIRST_N_DAYS'&&value.firstDays===undefined)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['firstDays'],message:'Indica cuántos días se compararán.'});
  if(value.mode!=='FIRST_N_DAYS'&&value.firstDays!==undefined)
    ctx.addIssue({code:z.ZodIssueCode.custom,path:['firstDays'],message:'Los días iniciales solo se usan en ese modo.'});
});
export const PlatformInstitutionComparisonSchema={body:comparisonBody};
export const platformAnalyticsFeatures=features;
export type PlatformAnalyticsQueryInput=z.infer<typeof analyticsQuery>;
export type PlatformAnalyticsExportQueryInput=z.infer<typeof analyticsExportQuery>;
export type PlatformInstitutionComparisonInput=z.infer<typeof comparisonBody>;
