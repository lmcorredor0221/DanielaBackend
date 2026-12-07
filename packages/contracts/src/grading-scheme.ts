import { z } from 'zod';

export const GradingCutsSchema = z.array(z.object({
    id: z.string().min(1).max(64),
    name: z.string().trim().min(1).max(100),
    weightBps: z.number().int().min(1).max(10000),
    workshopShareBps: z.number().int().min(0).max(10000)
  }).strict()).min(1).max(30).superRefine((cuts,ctx)=>{
  if(cuts.reduce((sum,cut)=>sum+cut.weightBps,0)!==10000)
    ctx.addIssue({code:z.ZodIssueCode.custom,message:'Los cortes deben sumar 100 %.'});
  if(new Set(cuts.map(cut=>cut.id)).size!==cuts.length)
    ctx.addIssue({code:z.ZodIssueCode.custom,message:'Los identificadores de los cortes deben ser únicos.'});
});

/** Structure can exist before any workshops. Associations are configured separately. */
export const SectionGradingSchemeSchema = z.object({
  schemaVersion: z.literal(1),
  cuts: GradingCutsSchema,
  assignmentCuts: z.record(z.string().min(1).max(64))
}).strict().superRefine((value,ctx)=>{
  const ids=new Set(value.cuts.map(cut=>cut.id));
  if(Object.values(value.assignmentCuts).some(id=>!ids.has(id)))
    ctx.addIssue({code:z.ZodIssueCode.custom,message:'Cortes duplicados o asignaciones sin corte válido.'});
});
export type SectionGradingScheme = z.infer<typeof SectionGradingSchemeSchema>;
export const SectionGradingSchemeUpdateSchema = {
  body: z.object({expectedRevision:z.number().int().min(0),cuts:GradingCutsSchema}).strict()
};
