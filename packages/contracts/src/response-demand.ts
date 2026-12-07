import { z } from 'zod';

export const DemandLevelSchema=z.enum(['NOT_REQUIRED','OPTIONAL','REQUIRED']);
/** A learning product is evidence of learning; explanation, support and procedure are separate demands. */
const ResponseDemandV1Schema=z.object({
  version:z.literal(1),
  product:z.string().trim().min(3).max(900),
  justification:DemandLevelSchema,
  support:DemandLevelSchema,
  procedure:DemandLevelSchema.optional()
}).strict();
const ResponseDemandV2Schema=z.object({
  version:z.literal(2),
  product:z.string().trim().min(3).max(900),
  justification:DemandLevelSchema,
  support:DemandLevelSchema,
  procedure:DemandLevelSchema
}).strict();
export const ResponseDemandSchema=z.union([ResponseDemandV1Schema,ResponseDemandV2Schema]);
export type ResponseDemand=z.infer<typeof ResponseDemandSchema>;
export const ActivityPreparationSchema=z.object({
  assumedKnowledge:z.array(z.string().trim().min(1).max(240)).max(8),
  newLearning:z.string().trim().min(3).max(600),
  support:z.string().trim().min(3).max(900),
  rationale:z.string().trim().min(3).max(900),
  /** Only dependencies whose student-produced work is actually used, not every conceptual prerequisite. */
  contextActivityIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(6)
}).strict();
export type ActivityPreparation=z.infer<typeof ActivityPreparationSchema>;

/** No inferred demand for old published versions. */
export function resolveResponseDemand(item:any):ResponseDemand|undefined {
  const value=item?.activityPlan?.responseDemand;
  return value===undefined?undefined:ResponseDemandSchema.parse(value);
}
export function responseDemandInstruction(demand:ResponseDemand):string {
  return `Producto suficiente: ${demand.product}. Justificación: ${demand.justification}. Respaldo adicional: ${demand.support}. Procedimiento: ${demand.procedure||'NOT_REQUIRED'}. `+
    'product es una descripción textual del entregable mínimo, nunca un nivel de demanda: no escribas REQUIRED, OPTIONAL o NOT_REQUIRED en ese campo. ' +
    'NOT_REQUIRED y OPTIONAL no son requisitos de calificación: su ausencia no reduce logro ni confianza ni impide avanzar. '+
    'Una identificación correcta puede ser toda la evidencia de aprendizaje. Comprueba pertinencia y corrección del producto; '+
    'no pidas razones o fuentes adicionales por costumbre. Conserva siempre las citas internas del evaluador sobre la respuesta del estudiante. '+
    'Si REQUIRED, evalúa solo el alcance anunciado, aceptando una explicación breve suficiente. No añadas requisitos desde la referencia privada.';
}
