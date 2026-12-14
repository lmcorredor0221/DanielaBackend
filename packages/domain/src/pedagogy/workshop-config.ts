import { ValidationError } from '../errors.js';
import { authoringIntegrityFindings } from './authoring-diagnostics.js';
import { ResponseDemandSchema, ActivityPreparationSchema } from '@plataforma/contracts';
import { isWorkshopLanguage } from '@plataforma/contracts';
import { AssessmentDefaultsSchema, ItemAssessmentSpecSchema, ItemContextDependencyIdsSchema, ItemResponsePolicyOverrideSchema, ItemSupportPlanSchema, PhaseSupportPlanSchema, ResponsePolicySchema } from '@plataforma/contracts';

const aliases: Record<string,string> = {
  prereq:'prerequisites', feedback:'feedbackPolicy', adapt:'adaptationPolicy',
  interaction:'interactionPolicy', lang:'language', compIds:'competencyIds', evidences:'evidencesToCollect',
  recheck:'recheckExercise', achievement:'achievementCriterion'
};
function normalizeAliases(value: Record<string,any>, pairs: Record<string,string>): void {
  for (const [alias,canonical] of Object.entries(pairs)) {
    if (!Object.hasOwn(value,alias)) continue;
    if (Object.hasOwn(value,canonical) && JSON.stringify(value[alias]) !== JSON.stringify(value[canonical])) {
      throw new ValidationError(`Conflicto entre ${alias} y ${canonical}; revisa ambos valores.`);
    }
    value[canonical] = value[alias];
    delete value[alias];
  }
}

/**
 * Canonicalize a partial AI/import patch without applying full workshop rules.
 * Each source must be normalized independently before it is merged: a canonical
 * value in the base draft and a different alias in a new patch are an update,
 * while conflicting names inside the same source remain a validation error.
 */
export function normalizeWorkshopConfigPatch(input: unknown): Record<string,any> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Propuesta de configuración inválida.');
  const config = structuredClone(input) as Record<string,any>;
  normalizeAliases(config, aliases);
  if (Array.isArray(config.phases)) {
    for (const phase of config.phases) {
      if (!phase || typeof phase !== 'object' || Array.isArray(phase)) continue;
      if (!Array.isArray(phase.items)) continue;
      for (const item of phase.items) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
        normalizeAliases(item,{q:'question',expect:'expectedAnswerRegexes',explain:'explanation',sampleAnswer:'expectedSolution',comp:'competencyId'});
      }
    }
  }
  return config;
}

export const workshopAuthoringPatchFields = [
  'objective','concepts','prerequisites','outOfScope','interactionPolicy','explainWhen','hintsPolicy','maxHints',
  'hintGenerationMode','effortTolerancePercent','feedbackPolicy','adaptationPolicy','evidencesToCollect',
  'recheckExercise','achievementCriterion','evalMode','visualStyle','exampleQ','exampleA',
  'rubricCriteria','phases','pedagogicalWelcome','pedagogicalDesignVersion','pedagogicalReview',
  'caseAnchor','caseFactLedger','caseLedgerVersion','curriculumFocus','tutorRules','assessmentDefaults'
] as const;
const authoringFields = new Set<string>(workshopAuthoringPatchFields);

export function mergeWorkshopConfigPatch(
  baseInput: unknown,
  patchInput: unknown,
  options: {scope?:string;lockedFields?:string[];targetPhaseIndex?:number;itemAction?:'ADD'|'REPLACE';targetItemId?:string} = {}
): Record<string,any> {
  const base=normalizeWorkshopConfigPatch(baseInput);
  const patch=normalizeWorkshopConfigPatch(patchInput);
  const scope=options.scope||'FULL';
  const locked=new Set((options.lockedFields||[]).map(field=>aliases[field]||field));
  const allowed=scope==='FULL'?authoringFields:
    scope==='PHASES'||scope==='HINTS'?new Set(['phases']):
    scope==='RUBRIC'?new Set(['rubricCriteria']):
    scope==='ITEM'?new Set(['phases']):new Set<string>();
  const result=structuredClone(base);
  if(scope==='PHASES'&&options.targetPhaseIndex!==undefined){
    if(locked.has('phases'))throw new ValidationError('La fase está bloqueada y no se puede regenerar.');
    const index=options.targetPhaseIndex;
    if(!Number.isInteger(index)||index<0||index>=result.phases?.length)throw new ValidationError('Índice de fase de destino inválido.');
    if(!Array.isArray(patch.phases)||patch.phases.length!==1)throw new ValidationError('La regeneración focal debe contener exactamente una fase.');
    const replacement=patch.phases[0];
    if(!Array.isArray(replacement.items)||!replacement.items.length)throw new ValidationError('La fase regenerada debe conservar preguntas.');
    const otherIds=new Set((result.phases||[]).flatMap((phase:any,pi:number)=>pi===index?[]:(phase.items||[]).map((item:any)=>item.id).filter(Boolean)));
    const ids=replacement.items.map((item:any)=>item.id);
    if(ids.some((id:any)=>typeof id!=='string'||!id.trim())||new Set(ids).size!==ids.length)throw new ValidationError('La fase regenerada requiere identificadores únicos por pregunta.');
    if(ids.some((id:string)=>otherIds.has(id)))throw new ValidationError('La fase regenerada contiene un identificador ajeno a su destino.');
    result.phases[index]=structuredClone(replacement);
  }
  for(const [key,value] of Object.entries(patch)){
    if(!allowed.has(key)||locked.has(key))continue;
    if(scope==='ITEM'&&key==='phases')throw new ValidationError('Una propuesta ITEM debe identificar el ítem que se actualizará o añadirá.');
    if(scope==='PHASES'&&options.targetPhaseIndex!==undefined&&key==='phases')continue;
    result[key]=structuredClone(value);
  }
  if(scope==='ITEM'&&patch.item!==undefined&&!locked.has('phases')){
    const phaseIndex=options.targetPhaseIndex;
    if(phaseIndex===undefined||!Number.isInteger(phaseIndex)||phaseIndex<0||phaseIndex>=result.phases?.length)
      throw new ValidationError('La propuesta ITEM requiere una fase de destino válida.');
    const action=options.itemAction||'ADD';
    if(!['ADD','REPLACE'].includes(action))throw new ValidationError('Acción de pregunta focal inválida.');
    if(action==='REPLACE'&&(!options.targetItemId||options.targetItemId!==patch.item.id))throw new ValidationError('El reemplazo debe conservar la identidad de la pregunta de destino.');
    if(action==='ADD'&&options.targetItemId!==undefined)throw new ValidationError('Una adición no puede incluir identidad de reemplazo.');
    const normalized=normalizeWorkshopConfigPatch({phases:[{items:[patch.item]}]}).phases[0].items[0];
    const items=result.phases[phaseIndex].items;
    if(!normalized.id)throw new ValidationError('La pregunta focal debe tener un identificador estable.');
    const matches=(result.phases||[]).flatMap((phase:any,pi:number)=>(phase.items||[]).map((item:any,ii:number)=>({item,pi,ii}))).filter((row:any)=>row.item.id===normalized.id);
    if(action==='REPLACE'){
      const targetMatches=(result.phases||[]).flatMap((phase:any,pi:number)=>(phase.items||[]).map((item:any,ii:number)=>({item,pi,ii})))
        .filter((row:any)=>row.item.id===options.targetItemId);
      if(targetMatches.length!==1||targetMatches[0].pi!==phaseIndex)throw new ValidationError('No se encontró la pregunta de destino en la fase indicada.');
      if(matches.length!==1||matches[0].pi!==phaseIndex||matches[0].ii!==targetMatches[0].ii)throw new ValidationError('La pregunta reemplazada no puede cambiar de identidad o posición.');
      items[targetMatches[0].ii]=normalized;
    }else{
      if(matches.length)throw new ValidationError('La pregunta nueva tiene un identificador duplicado.');
      items.push(normalized);
    }
  }
  // Server-generated review metadata belongs to the resulting content for every scope.
  for(const field of ['pedagogicalDesignVersion','pedagogicalReview'])if(patch[field]!==undefined&&!locked.has(field))result[field]=structuredClone(patch[field]);
  return result;
}

/** Copy-only legacy adapter: historical published JSON is never rewritten. */
export function normalizeWorkshopConfig(input: unknown): Record<string,any> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Configuración de taller inválida.');
  const config = normalizeWorkshopConfigPatch(input);
  if(config.language!==undefined&&!isWorkshopLanguage(config.language))throw new ValidationError('El idioma del taller debe ser español, inglés, francés o portugués.');
  if (config.schemaVersion != null && ![1,2].includes(config.schemaVersion)) throw new ValidationError('Versión de configuración no soportada.');
  if (config.responsePolicy !== undefined) config.responsePolicy = ResponsePolicySchema.parse(config.responsePolicy);
  if (config.assessmentDefaults !== undefined) config.assessmentDefaults = AssessmentDefaultsSchema.parse(config.assessmentDefaults);
  if (config.knowledgeSourceRoles !== undefined) {
    if (!config.knowledgeSourceRoles || typeof config.knowledgeSourceRoles !== 'object' || Array.isArray(config.knowledgeSourceRoles)) throw new ValidationError('Roles de fuentes inválidos.');
    for (const [id, role] of Object.entries(config.knowledgeSourceRoles)) {
      if (!config.knowledgeSourceIds?.includes(id) || !['AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE'].includes(String(role))) throw new ValidationError('El rol documental requiere una fuente seleccionada y un uso válido.');
    }
  }
  for (const key of ['competencyIds','knowledgeSourceIds'] as const) {
    if (config[key] === undefined) continue;
    if (!Array.isArray(config[key]) || config[key].some((id:any) => typeof id !== 'string' || !id.trim() || id.length > 64)) {
      throw new ValidationError(`${key}: se requiere una lista de identificadores válidos.`);
    }
    if (new Set(config[key]).size !== config[key].length) throw new ValidationError(`${key}: identificador duplicado.`);
  }
  const focus=config.curriculumFocus;
  if(focus!==undefined){
    if(!focus||typeof focus!=='object'||Array.isArray(focus))throw new ValidationError('curriculumFocus debe ser un objeto de selección curricular.');
    for(const key of ['competencyIds','learningObjectiveIds','conceptIds','curriculumCriterionIds']){
      const values=focus[key]??[];
      if(!Array.isArray(values)||values.length>24||values.some((id:any)=>typeof id!=='string'||!id.trim()||id.length>64)||new Set(values).size!==values.length)
        throw new ValidationError(`curriculumFocus.${key}: selecciona identificadores válidos y no repetidos.`);
    }
  }
  if (config.phases != null && !Array.isArray(config.phases)) throw new ValidationError('Las fases deben ser una lista.');
  const orderedItems:Array<{id:string;phaseIndex:number;itemIndex:number;item:any}>=[];
  for (const [pi,phase] of (config.phases ?? []).entries()) {
    if (!phase || !Array.isArray(phase.items)) throw new ValidationError(`Ítems inválidos en fase ${pi+1}.`);
    if(typeof phase.supportPlan==='string'){
      // Legacy descriptive text was never an executable student resource; preserve it for later review.
      phase.legacySupportDescription=phase.supportPlan;delete phase.supportPlan;
    }
    if(phase.supportPlan!==undefined){
      phase.supportPlan=PhaseSupportPlanSchema.parse(phase.supportPlan);
      const phaseItemIds=new Set(phase.items.map((item:any)=>String(item?.id||'')));
      if(phase.supportPlan.questionIds.some((id:string)=>!phaseItemIds.has(id)))
        throw new ValidationError(`El apoyo de la fase ${pi+1} referencia una pregunta que no pertenece a esa fase.`);
    }
    for (const [ii,item] of phase.items.entries()) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ValidationError('Ítem inválido.');
      if(item.activityPlan?.responseDemand!==undefined)item.activityPlan.responseDemand=ResponseDemandSchema.parse(item.activityPlan.responseDemand);
      if(item.activityPlan?.preparation!==undefined)item.activityPlan.preparation=ActivityPreparationSchema.parse(item.activityPlan.preparation);
      const legacy=item.assessmentSpec;
      if(legacy&&[3,4].includes(legacy.version)&&(legacy.supportPlanMode||legacy.supportPlan)){
        if(legacy.supportPlan&&legacy.supportPlan.type!=='NONE'&&item.supportPlan&&item.supportPlan.type!=='NONE'&&JSON.stringify(ItemSupportPlanSchema.parse(legacy.supportPlan))!==JSON.stringify(ItemSupportPlanSchema.parse(item.supportPlan)))
          throw new ValidationError('Hay dos apoyos diferentes. Selecciona cuál conservar en la pregunta.');
        item.supportPlanMode??=item.supportPlan?(item.supportPlan.type==='NONE'?'NONE':'CUSTOM'):legacy.supportPlanMode||(legacy.supportPlan?.type==='NONE'?'NONE':'CUSTOM');
        if(item.supportPlanMode==='CUSTOM')item.supportPlan??=legacy.supportPlan;
        else delete item.supportPlan;
        delete legacy.supportPlanMode;delete legacy.supportPlan;
      }
      if(item.supportPlan!==undefined)item.supportPlan=ItemSupportPlanSchema.parse(item.supportPlan);
      if(item.responsePolicyOverride!==undefined)item.responsePolicyOverride=ItemResponsePolicyOverrideSchema.parse(item.responsePolicyOverride);
      if(item.supportPlanMode!==undefined&&!['INHERIT','CUSTOM','NONE'].includes(item.supportPlanMode))throw new ValidationError('Modo de apoyo de pregunta inválido.');
      if(item.supportPlanMode==='CUSTOM'&&!item.supportPlan)throw new ValidationError('Configura el apoyo personalizado de la pregunta.');
      if(item.contextDependencyIds!==undefined)item.contextDependencyIds=ItemContextDependencyIdsSchema.parse(item.contextDependencyIds);
      if (item.assessmentSpec !== undefined) {
        item.assessmentSpec = ItemAssessmentSpecSchema.parse(item.assessmentSpec);
        if (item.assessmentSpec.requirements.some((r:any) => !item.curriculum?.criterionIds?.includes(r.criterionId))) throw new ValidationError('Cada requisito debe vincularse a un criterio del ítem.');
      }
      if (config.schemaVersion !== 2 && !item.id) item.id = `legacy_p${pi}_i${ii}`;
      orderedItems.push({id:String(item.id),phaseIndex:pi,itemIndex:ii,item});
    }
  }
  const itemPositions=new Map(orderedItems.map((row,index)=>[row.id,index]));
  for(const [index,row] of orderedItems.entries())for(const dependencyId of row.item.contextDependencyIds||[]){
    const dependencyPosition=itemPositions.get(dependencyId);
    if(dependencyPosition===undefined||dependencyPosition>=index)
      throw new ValidationError('El contexto de una pregunta sólo puede depender de preguntas anteriores del mismo taller.');
  }
  return config;
}

function ids(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length===0 || value.some(v=>typeof v!=='string'||!v.trim()||v.length>64)) {
    throw new ValidationError(`${label}: se requieren identificadores explícitos.`);
  }
  if (new Set(value).size !== value.length) throw new ValidationError(`${label}: identificador duplicado.`);
  return value;
}

function optionalIds(value: unknown, label: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length>120 || value.some(v=>typeof v!=='string'||!v.trim()||v.length>64)) throw new ValidationError(`${label}: identificadores inválidos.`);
  if (new Set(value).size !== value.length) throw new ValidationError(`${label}: identificador duplicado.`);
  return value;
}

export function validateCanonicalWorkshop(config: Record<string,any>): void {
  const incomplete=authoringIntegrityFindings(config);
  if(incomplete.length)throw new ValidationError(incomplete.map(f=>`${f.code}: ${f.path}: ${f.message}`).join(' '));
  if (config.schemaVersion !== 2) return;
  if (!['MANUAL','AI','DOCUMENT'].includes(config.creationMode)) throw new ValidationError('Selecciona la modalidad de creación.');
  if (typeof config.academicContext?.subjectId !== 'string' || !config.academicContext.subjectId.trim()
    || typeof config.academicContext?.gradeLevel !== 'string' || !config.academicContext.gradeLevel.trim()) {
    throw new ValidationError('El contexto requiere asignatura y grado explícitos.');
  }
  const criteria = ids(config.rubricCriteria?.map((c:any)=>c.id),'Criterios');
  const seen = new Set<string>();
  if (!Array.isArray(config.phases) || !config.phases.length) throw new ValidationError('El taller requiere fases.');
  for (const phase of config.phases) {
    if (!Array.isArray(phase.items)||!phase.items.length) throw new ValidationError('Cada fase requiere preguntas.');
    for (const item of phase.items) {
      ids([item.id],'Ítem');
      if (seen.has(item.id)) throw new ValidationError(`Ítem duplicado: ${item.id}.`);
      seen.add(item.id);
      if (typeof item.question!=='string'||!item.question.trim()) throw new ValidationError('Cada ítem requiere enunciado.');
      if (item.semanticVerificationRequired != null && typeof item.semanticVerificationRequired !== 'boolean') {
        throw new ValidationError('La verificación semántica adicional debe ser una selección booleana.');
      }
      if (typeof item.maxPoints!=='number'||!Number.isFinite(item.maxPoints)||item.maxPoints<=0||item.maxPoints>1000000
        || Math.abs(item.maxPoints*10000-Math.round(item.maxPoints*10000))>0.000001) {
        throw new ValidationError('Puntaje máximo inválido; máximo cuatro decimales.');
      }
      if (!item.expectedSolution?.trim() && !item.mathVerification && !item.expectedAnswerRegexes?.length) {
        throw new ValidationError('Cada ítem requiere respuesta o referencia esperada revisable.');
      }
      const mapping=item.curriculum;
      for (const key of ['competencyIds','learningObjectiveIds','conceptIds','curriculumCriterionIds']) optionalIds(mapping?.[key],key);
      ids(mapping?.criterionIds,'criterionIds');
      if (mapping.criterionIds.some((id:string)=>!criteria.includes(id))) throw new ValidationError('Criterio de ítem ajeno a la rúbrica.');
    }
  }
}
