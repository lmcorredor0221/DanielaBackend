import {z} from 'zod';

export const AUTHORING_PREPARATION_POLICY_VERSION='2';
export const AuthoringPreparationFindingSchema=z.object({
  kind:z.enum(['MISSING','EXPOSURE','UNCERTAIN','PLAN_CONFLICT']),
  supportKind:z.enum(['GENERAL_RULE','ANALOGOUS_EXAMPLE','TARGET_SOLUTION','RESOURCE','OTHER']),
  relation:z.enum(['BACKGROUND','DISTINCT_TASK','ASSESSED_PRODUCT','UNDETERMINED']),
  // Accepted only for compatibility with older cached/model output. The server
  // derives the canonical action from kind and never trusts this value.
  action:z.enum(['MATERIALIZE','REMOVE_EXPOSURE','TEACHER_REVIEW','REGENERATE']).optional()
}).strict();
export const AUTHORING_PREPARATION_ACTIONS={
  MATERIALIZE:'Materializa la ayuda planificada con datos concretos, conservando trabajo evaluable para el estudiante y sin resolver su producto.',
  REMOVE_EXPOSURE:'Retira del campo público citado el producto evaluado o su resolución; conserva la preparación permitida, la consigna y la referencia privada.',
  TEACHER_REVIEW:'Aclara el objetivo y la ayuda permitida antes de revisar de nuevo; la incertidumbre no autoriza aprobación ni publicación.',
  REGENERATE:'Revisa la preparación o regenera esta pregunta o fase con un plan compatible; no fuerces un parche del escenario ni cambies campos protegidos.'
} as const;
/** PLAN diagnoses intent, not resources that QUESTION_ITEM has yet to produce. */
export const AuthoringPlanPreparationFindingSchema=AuthoringPreparationFindingSchema.pick({supportKind:true,relation:true}).extend({
  kind:z.enum(['MISSING_INTENT','FUTURE_MATERIALIZATION','EXPOSURE','UNCERTAIN'])
}).strict();
export const AUTHORING_PLAN_PREPARATION_GUIDANCE=[
  'En PLAN usa planPreparation={kind:MISSING_INTENT|FUTURE_MATERIALIZATION|EXPOSURE|UNCERTAIN,supportKind,relation} para todo hallazgo sobre preparación. El servidor deriva código, severidad, acción y etapa; no uses UNPREPARED_DEMAND sin este diagnóstico.',
  'MISSING_INTENT significa que falta la preparación pedagógica necesaria para la demanda actual; no significa que aún no estén redactados los datos, gráfica, tabla, consigna o pistas. Una intención de recurso prevista en el plan es FUTURE_MATERIALIZATION y se comprueba en WORKSHOP_REVIEW, antes de aceptar contenido completo.',
  'EXPOSURE en PLAN exige una contradicción actual explícita: cita preparation, responseDemand.product y evidenceUnits de la misma actividad que demuestren que el apoyo entrega precisamente el producto evaluado. Un dato del problema, regla general o gráfica para interpretar no es automáticamente una solución. Si todavía no existen los datos para demostrarlo, usa UNCERTAIN y difiere a WORKSHOP_REVIEW; no inventes respuesta privada ni pidas al docente editar una pregunta aún inexistente.',
  'MISSING_INTENT y FUTURE_MATERIALIZATION usan BACKGROUND o DISTINCT_TASK; EXPOSURE usa TARGET_SOLUTION/ASSESSED_PRODUCT; UNCERTAIN usa UNDETERMINED. Conserva una tarea propia evaluable. Si una revisión previa pidió concretar un recurso y ahora parece resolver la tarea, distingue el nuevo defecto, explica la relación con la demanda y conserva datos útiles: no ordenes borrar el recurso por su sola existencia.'
].join('\n');
export function resolvePlanPreparationReviewDisposition(issue:any):any {
  const parsed=AuthoringPlanPreparationFindingSchema.safeParse(issue?.planPreparation);
  if(!parsed.success)return {reason:'plan-preparation-metadata-required'};
  const p=parsed.data;
  if(['MISSING_INTENT','FUTURE_MATERIALIZATION'].includes(p.kind)&&(!['BACKGROUND','DISTINCT_TASK'].includes(p.relation)||p.supportKind==='TARGET_SOLUTION'))return {reason:'plan-preparation-missing-relation-invalid'};
  if(p.kind==='EXPOSURE'&&(p.relation!=='ASSESSED_PRODUCT'||p.supportKind!=='TARGET_SOLUTION'))return {reason:'plan-preparation-exposure-needs-assessed-product'};
  if(p.kind==='UNCERTAIN'&&p.relation!=='UNDETERMINED')return {reason:'plan-preparation-uncertainty-relation-invalid'};
  return {
    MISSING_INTENT:{code:'UNPREPARED_DEMAND',concern:'PREPARATION_GAP',basis:'MISSING_PREPARATION',severity:'BLOCKER',suggestedAction:'Completa la intención de preparación para la demanda citada; conserva el producto y deja la materialización a QUESTION_ITEM.'},
    FUTURE_MATERIALIZATION:{code:'DEMAND_CONFLICT',concern:'FUTURE_PRESENTATION',basis:'FUTURE_PRESENTATION_ABSENT',severity:'WARN',deferTo:'WORKSHOP_REVIEW',suggestedAction:'Materializa el recurso previsto al redactar la pregunta y valida su disponibilidad antes de aceptar el taller.'},
    EXPOSURE:{code:'HINT_SCOPE',concern:'CURRENT_PLAN_CONTRADICTION',basis:'CURRENT_PLAN_CONTRADICTION',severity:'BLOCKER',suggestedAction:'Sustituye la resolución planificada por preparación útil que conserve trabajo evaluable, sin cambiar la demanda ni la evaluación.'},
    UNCERTAIN:{code:'PLAN_PREPARATION_UNCERTAIN',concern:'PEDAGOGICAL_UNCERTAINTY',basis:'INSUFFICIENT_EVIDENCE',severity:'WARN',deferTo:'WORKSHOP_REVIEW',suggestedAction:'Contrasta el apoyo con la consigna, referencia privada y requisitos cuando se materialice la pregunta.'}
  }[p.kind];
}
export const AUTHORING_PREPARATION_GUIDANCE=[
  'Política de preparación v2, compartida por diseño, redacción de preguntas, revisión y reparación: decide por el producto y el objetivo de ESTA actividad, no por asignatura, símbolos, palabras coincidentes o parecido superficial.',
  'Antes de juzgar exposición, identifica: (1) producto mínimo en activityPlan.responseDemand.product y question; (2) dimensiones independientes REQUIRED de justification/support/procedure; (3) el requisito local y criterio que califican cada producto; y (4) la respuesta privada. Una fuente pública expone solo si entrega un resultado, clasificación, evidencia o pasos que el estudiante debe producir y que la evaluación realmente califica. Compara el contenido citado con esos productos; la cita demuestra de dónde viene el texto, no que revele la respuesta.',
  'Una regla general puede preparar la aplicación a un caso nuevo (BACKGROUND); no es una filtración por sí sola aunque use la misma notación. Un ejemplo distinto puede ser ANALOGOUS_EXAMPLE/DISTINCT_TASK si aún deja una tarea propia evaluable. Si resuelve el mismo producto o completa los pasos que la rúbrica califica, es EXPOSURE/ASSESSED_PRODUCT, aunque cambie números. Nombrar una regla o método no equivale a mostrar su aplicación ni a completar la justificación/procedimiento pedido.',
  'Distingue la ayuda inicial, las pistas ON_REQUEST y el recurso REQUIRED_INPUT que está efectivamente disponible. No declares ausente un recurso resuelto que el estudiante ve; una promesa futura no materializa sus datos. Evalúa también las pistas tardías: su nivel no las exime de revelar un producto.',
  'En WORKSHOP, el LLM devuelve para un hallazgo de preparación solo preparation={kind:MISSING|EXPOSURE|UNCERTAIN|PLAN_CONFLICT,supportKind:GENERAL_RULE|ANALOGOUS_EXAMPLE|TARGET_SOLUTION|RESOURCE|OTHER,relation:BACKGROUND|DISTINCT_TASK|ASSESSED_PRODUCT|UNDETERMINED}, sourceId/quote y evidencia verificable. No elijas code, severity, action ni suggestedAction: el servidor los deriva de kind. PREPARATION_NOT_MATERIALIZED corresponde a MISSING; PREPARATION_REVEALS_ANSWER a EXPOSURE; PREPARATION_UNCERTAIN a UNCERTAIN; PREPARATION_PLAN_CONFLICT a PLAN_CONFLICT. No uses EXPOSURE para pedir un ejemplo ausente.',
  'Para MISSING cita el scenario actual, preparation.support y la demanda del mismo ítem. Para EXPOSURE cita la fuente pública exacta, la demanda, expectedSolution privada y, cuando exista, el requisito/criterio local que define lo evaluado. Si la demanda incluye una dimensión REQUIRED, contrasta esa dimensión; no supongas que revelar el resultado también revela el procedimiento o justificación, ni al revés.',
  'MISSING y EXPOSURE son bloqueos verificables. Si no hay evidencia suficiente para decidir, informa UNCERTAIN/UNDETERMINED; la revisión queda pendiente y no se repara ni aprueba automáticamente. Si el plan protegido obliga a revelar el producto, informa PLAN_CONFLICT/ASSESSED_PRODUCT; requiere regeneración selectiva o decisión docente. No inventes aprobación humana ni cambies el producto/rúbrica para hacer encajar el escenario.',
  'El reparador cambia solo la fuente pública implicada y conserva el producto, respuesta privada, requisitos, criterios y dimensiones de respuesta. Materializa la orientación permitida o retira la parte que resuelve un producto efectivamente evaluado; no borra toda ayuda por defecto ni altera la evaluación. Revisa repairDecisions y sus hashes; no inviertas una reparación para la misma fuente/demanda sin conflicto nuevo verificable.'
].join('\n');
export function isPreparationReviewCode(code:unknown):boolean{return typeof code==='string'&&code.startsWith('PREPARATION_')}
export function resolvePreparationReviewDisposition(issue:any):{kind:string;code:string;severity:'BLOCKER'|'WARN';action:keyof typeof AUTHORING_PREPARATION_ACTIONS;suggestedAction:string}|{reason:string}{
  const parsed=AuthoringPreparationFindingSchema.safeParse(issue?.preparation);
  if(!parsed.success)return {reason:'preparation-metadata-invalid'};
  const p=parsed.data;
  if(p.kind==='MISSING'&&(!['BACKGROUND','DISTINCT_TASK'].includes(p.relation)||p.supportKind==='TARGET_SOLUTION'))return {reason:'missing-preparation-cannot-disclose-product'};
  if(['EXPOSURE','PLAN_CONFLICT'].includes(p.kind)&&p.relation!=='ASSESSED_PRODUCT')return {reason:'exposure-needs-assessed-product'};
  if(p.kind==='UNCERTAIN'&&p.relation!=='UNDETERMINED')return {reason:'uncertainty-relation-mismatch'};
  const decisions={
    MISSING:{code:'PREPARATION_NOT_MATERIALIZED',severity:'BLOCKER' as const,action:'MATERIALIZE' as const},
    EXPOSURE:{code:'PREPARATION_REVEALS_ANSWER',severity:'BLOCKER' as const,action:'REMOVE_EXPOSURE' as const},
    UNCERTAIN:{code:'PREPARATION_UNCERTAIN',severity:'WARN' as const,action:'TEACHER_REVIEW' as const},
    PLAN_CONFLICT:{code:'PREPARATION_PLAN_CONFLICT',severity:'BLOCKER' as const,action:'REGENERATE' as const}
  }[p.kind];
  return {kind:p.kind,...decisions,suggestedAction:AUTHORING_PREPARATION_ACTIONS[decisions.action]};
}
