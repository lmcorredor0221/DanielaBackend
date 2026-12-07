import {z} from 'zod';
import {AuthoringComponentRequirementsSchema,type AuthoringComponentRequirements} from './authoring-components.js';

export const AuthoringGenerationScopeSchema=z.enum(['FULL','PHASES','HINTS','RUBRIC','ITEM']);
export type AuthoringGenerationScope=z.infer<typeof AuthoringGenerationScopeSchema>;

/** Server-derived authority for a stage response, never accepted from a model/client. */
export interface AuthoringGenerationContract {
  version:1;
  scope:AuthoringGenerationScope;
  baseRevision:number;
  lockedFields:string[];
  target?:{phaseIndex:number;phaseId?:string;itemAction?:'ADD'|'REPLACE';itemIndex?:number;itemId?:string};
  output:{kind:'WORKSHOP_PLAN'|'ITEM_FRAGMENT'|'PHASE_FRAGMENT';phaseCount:number|null;itemCount:number|null};
  coverage:'WORKSHOP'|'FRAGMENT';
}
export interface AuthoringPlanScopeIssue {
  code:string;path:string;expected:unknown;actual:unknown;message:string;allowedActions:string[];
}

/** Server-owned contract for materializing exactly one item from an approved activity plan. */
export interface AuthoringQuestionItemContract {
  version:1;
  stage:'QUESTION_ITEM';
  target:{phaseIndex:number;itemIndex:number;activityId:string;itemId?:string};
  output:{kind:'QUESTION_ITEM';itemCount:1};
  components?:AuthoringComponentRequirements;
}
export interface AuthoringQuestionItemIssue {
  code:string;path:string;expected:unknown;actual:unknown;message:string;
}

export function buildAuthoringQuestionItemContract(target:AuthoringQuestionItemContract['target'],components?:AuthoringComponentRequirements):AuthoringQuestionItemContract {
  if(!Number.isInteger(target.phaseIndex)||target.phaseIndex<0||!Number.isInteger(target.itemIndex)||target.itemIndex<0||!target.activityId.trim())
    throw new Error('El destino de materialización de pregunta es inválido.');
  return {version:1,stage:'QUESTION_ITEM',target:{...target},output:{kind:'QUESTION_ITEM',itemCount:1},
    ...(components?{components:AuthoringComponentRequirementsSchema.parse(components)}:{})};
}

/** Rejects sibling content and plan/evaluation edits instead of trimming them. */
export function authoringQuestionItemIssues(value:any,contract:AuthoringQuestionItemContract):AuthoringQuestionItemIssue[] {
  const issues:AuthoringQuestionItemIssue[]=[];
  const add=(code:string,path:string,expected:unknown,actual:unknown,message:string)=>issues.push({code,path,expected,actual,message});
  if(!value||typeof value!=='object'||Array.isArray(value)){
    add('AUTHORING_QUESTION_ITEM_CARDINALITY_INVALID','item',1,Array.isArray(value)?value.length:0,'La etapa debe devolver un único objeto de pregunta.');
    return issues;
  }
  for(const key of ['items','phases','phasePlan','activities'])if(Object.prototype.hasOwnProperty.call(value,key))
    add('AUTHORING_QUESTION_ITEM_CARDINALITY_INVALID',`item.${key}`,undefined,value[key],'La etapa de pregunta no puede devolver fases, actividades ni preguntas hermanas.');
  for(const key of ['activityPlan','criterionIds','rubricCriteria','rubricPlan','assessmentSpec'])if(Object.prototype.hasOwnProperty.call(value,key))
    add('AUTHORING_QUESTION_ITEM_PLAN_MUTATION',`item.${key}`,undefined,value[key],'La etapa no puede cambiar el diseño, los criterios ni la evaluación; esos datos los aporta el servidor.');
  if(String(value.activityId||'')!==contract.target.activityId)
    add('AUTHORING_QUESTION_ITEM_ACTIVITY_MISMATCH','item.activityId',contract.target.activityId,value.activityId??null,'La pregunta debe corresponder exactamente con la actividad congelada del diseño.');
  if(value.id!==undefined&&value.id!==contract.target.itemId)
    add('AUTHORING_QUESTION_ITEM_ID_INVALID','item.id',contract.target.itemId??null,value.id,'La identidad de pregunta la controla el servidor y no puede cambiarse desde la salida del modelo.');
  for(const key of ['question','expectedSolution','learningPurpose','cognitiveOperation','expectedEvidence','explanation',
    ...(contract.components?.scenario===false?[]:['scenario'])])
    if(typeof value[key]!=='string'||!value[key].trim())add('AUTHORING_QUESTION_ITEM_FIELD_REQUIRED',`item.${key}`,'texto no vacío',value[key]??null,`La pregunta requiere ${key} antes de continuar.`);
  const hintsCount=contract.components?.hintsCount??3;
  if(!Array.isArray(value.hints)||value.hints.length!==hintsCount||value.hints.some((hint:any)=>typeof hint!=='string'||!hint.trim()))
    add('AUTHORING_QUESTION_ITEM_HINTS_INVALID','item.hints',hintsCount,Array.isArray(value.hints)?value.hints.length:null,`La pregunta debe incluir ${hintsCount} pistas no vacías según su contrato.`);
  return issues;
}

/** One scope policy shared by DESIGN, PLAN review and PLAN repair. */
export function authoringPlanScopeGuidance(contract:AuthoringGenerationContract):string {
  if(contract.coverage==='WORKSHOP')return 'Devuelve el mapa del taller y distribuye en él el currículo seleccionado. Conserva los campos bloqueados; la rúbrica permanece fija cuando está bloqueada.';
  return `Devuelve SOLO el fragmento de destino: phasePlan contiene exactamente una fase local en el índice 0 con ${contract.output.itemCount} actividad(es). `+
    'El índice local 0 de la respuesta no cambia el destino real indicado en target.phaseIndex. '+
    'La configuración y las actividades ajenas son contexto de solo lectura: conservarlas significa OMITIRLAS de la respuesta, no copiarlas ni rediseñarlas. El servidor fusiona el fragmento en el borrador. '+
    'Asigna al fragmento únicamente currículo y criterios autorizados pertinentes a su propósito; no debe cubrir por sí solo todos los objetivos ni criterios del taller. La cobertura global se revisa sobre el taller fusionado. '+
    'Si la salida previa contiene otras fases o actividades, corrige su cardinalidad generando exclusivamente el destino autorizado; no conserves el tamaño de una salida fuera de alcance. No alteres la rúbrica ni las políticas bloqueadas.';
}

/** Does not trim or mutate a response to make it pass. */
export function authoringPlanScopeIssues(design:any,contract:AuthoringGenerationContract):AuthoringPlanScopeIssue[] {
  if(contract.coverage!=='FRAGMENT')return [];
  const phases=Array.isArray(design?.phasePlan)?design.phasePlan:[];
  const findings:AuthoringPlanScopeIssue[]=[];
  const allowedActions=['Devolver solo el fragmento autorizado; omitir contexto ajeno sin modificar el borrador.'];
  if(phases.length!==1)findings.push({code:'AUTHORING_PLAN_PHASE_COUNT',path:'phasePlan',expected:1,actual:phases.length,
    message:'El fragmento focal debe contener exactamente una fase local.',allowedActions});
  if(phases[0]?.itemCount!==contract.output.itemCount)findings.push({code:'AUTHORING_PLAN_ITEM_COUNT',path:'phasePlan[0].itemCount',expected:contract.output.itemCount,actual:phases[0]?.itemCount??null,
    message:`El fragmento focal requiere exactamente ${contract.output.itemCount} actividad(es).`,allowedActions});
  const count=Array.isArray(phases[0]?.activities)?phases[0].activities.length:0;
  if(count!==contract.output.itemCount)findings.push({code:'AUTHORING_PLAN_ACTIVITY_COUNT',path:'phasePlan[0].activities',expected:contract.output.itemCount,actual:count,
    message:`El fragmento focal debe materializar ${contract.output.itemCount} ficha(s) de actividad.`,allowedActions});
  return findings;
}
