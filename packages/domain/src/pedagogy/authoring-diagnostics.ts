import { graphInputs, resolveItemSupportPlan, ItemSupportPlanSchema,AuthoringComponentRequirementsSchema,authoringComponentInventory } from '@plataforma/contracts';
import { activityDemandIssues, pedagogicalContentHash } from './design-quality.js';
import {auditAuthoringResourceMath,authoringResourceMathFindings} from './authoring-resource-math.js';

export const AUTHORING_DIAGNOSTICS_VERSION = '6';

export type AuthoringDiagnostic = {
  code: string;
  severity: 'ERROR' | 'WARN' | 'INFO';
  path: string;
  message: string;
  action?: string;
};

export type AuthoringDiagnostics = {
  ruleVersion: string;
  findings: AuthoringDiagnostic[];
  pending: string[];
};

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';

/** Recognize only the shipped placeholder text, not short or context-dependent valid questions. */
export function authoringContentFindings(config: any): AuthoringDiagnostic[] {
  const phases = Array.isArray(config?.phases) ? config.phases : [];
  const findings: AuthoringDiagnostic[] = [];
  const missing = (path: string) => findings.push({ code: 'AUTHORING_QUESTIONS_MISSING', severity: 'WARN', path,
    message: 'Faltan preguntas en esta parte del borrador.', action: path === 'phases' ? 'Añadir fase' : 'Añadir pregunta' });
  if (!phases.length) missing('phases');
  for (const [pi, phase] of phases.entries()) {
    const items = Array.isArray(phase?.items) ? phase.items : [];
    if (!items.length) missing(`phases[${pi}]`);
    for (const [ii, item] of items.entries()) {
      const question = text(item?.question || item?.q || item?.prompt);
      const reference = text(item?.expectedSolution || item?.sampleAnswer);
      const generic = ['Resuelve el ejercicio planteado y explica tu procedimiento.',
        'Observa el apoyo visual de esta fase y explica con tus palabras cómo llegaste a tu resultado y por qué funciona.',
        'Comprobación: aplica lo aprendido a un caso nuevo observando los datos y explica tu resultado.',
        'Escribe el enunciado de la actividad...'].includes(question);
      const genericReference = !reference || reference === 'respuesta' || reference === 'Analizando la tabla/gráfico paso a paso se comprueba la relación esperada en el ejercicio.';
      if (!question || (generic && genericReference && !text(item?.scenario || phase?.scenario) && !item?.mathVerification))
        findings.push({ code: generic ? 'AUTHORING_TEMPLATE_INCOMPLETE' : 'AUTHORING_QUESTION_EMPTY', severity: 'WARN',
          path: `phases[${pi}].items[${ii}]`, message: generic
            ? 'Esta pregunta conserva una plantilla incompleta: escribe el ejercicio concreto y su referencia esperada.'
            : 'Esta pregunta todavía no tiene enunciado.', action: 'Editar pregunta' });
    }
  }
  return findings;
}

/** Acceptance checks apply equally to legacy, manual, imported and generated content. */
export function authoringIntegrityFindings(config:any):AuthoringDiagnostic[] {
  const findings=authoringContentFindings(config).map(f=>({...f,severity:'ERROR' as const}));
  const add=(code:string,path:string,message:string)=>findings.push({code,path,message,severity:'ERROR',action:'Editar pregunta o material requerido'});
  const seen=new Set<string>();
  for(const [pi,phase] of (config?.phases||[]).entries())for(const [ii,item] of (phase.items||[]).entries()){
    const path=`phases[${pi}].items[${ii}]`;
    if(item.activityPlan?.componentRequirements!==undefined){
      const parsed=AuthoringComponentRequirementsSchema.safeParse(item.activityPlan.componentRequirements);
      if(!parsed.success)add('AUTHORING_COMPONENT_REQUIREMENTS_INVALID',path+'.activityPlan.componentRequirements','La declaración de componentes de la actividad es inválida.');
      else for(const row of authoringComponentInventory({activity:item.activityPlan,item,phase,stage:'WORKSHOP_REVIEW',path,language:config.language??config.lang}))
        if(row.code)findings.push({code:row.code,path:row.path,severity:'ERROR',message:`El componente ${row.component} requerido está ${row.state}.`,action:row.action});
    }
    if(item.id&&seen.has(item.id))add('AUTHORING_ITEM_ID_DUPLICATE',path,'Dos preguntas comparten un identificador duplicado; corrige los identificadores antes de revisar.');
    if(item.id)seen.add(item.id);
    const reference=text(item.expectedSolution||item.sampleAnswer);
    if((!reference&&!item.mathVerification&&!item.expectedAnswerRegexes?.length&&!item.expect?.length)||(reference==='respuesta'&&findings.some(f=>f.path===path&&f.code==='AUTHORING_TEMPLATE_INCOMPLETE'))||reference==='Analizando la tabla/gráfico paso a paso se comprueba la relación esperada en el ejercicio.')
      add('AUTHORING_REFERENCE_MISSING',path+'.expectedSolution','Falta una referencia privada concreta y revisable para evaluar esta pregunta.');
    const resource=resolveItemSupportPlan(phase,item);
    if(resource?.type==='FUNCTION_GRAPH'&&item.assessmentSpecNeedsReview?.spec&&!item.assessmentSpec)
      add('AUTHORING_GRAPH_ASSESSMENT_STALE',path+'.assessmentSpec','La evaluación anterior quedó pendiente. Revisa la referencia y los criterios de la pregunta con gráfica.');
    const raw=item.supportPlan??item.assessmentSpec?.supportPlan;
    const shared=phase.supportPlan;
    if(raw&&!ItemSupportPlanSchema.safeParse(raw).success||shared?.questionIds?.includes(item.id)&&!ItemSupportPlanSchema.safeParse(shared.plan).success)
      add('AUTHORING_MATERIAL_INVALID',path+'.supportPlan','El material no está materializado: revisa tipo, filas, columnas, valores y visibilidad.');
    // Only explicit deictic references are certain; semantic sufficiency belongs to the reviewer.
    const prompt=[item.question||item.q||item.prompt,item.scenario,...(item.hints||[]),item.explanation].filter(v=>typeof v==='string').join(' ');
    const graphCount=graphInputs(item);
    const depends=graphCount>0||/\b(?:tabla|gr[aá]fic[oa]|mapa|matriz|diagrama)\s+(?:siguiente|anterior|adjunt[oa]|de abajo|de arriba)\b|\bapoyo visual de esta fase\b/i.test(prompt);
    if(depends&&(!resource||resource.usage!=='REQUIRED_INPUT'))
      add('AUTHORING_REQUIRED_MATERIAL_MISSING',path+'.supportPlan','La pregunta o pista remite a material que no está disponible como entrada requerida. Materialízalo o reformula la referencia.');
    if(resource?.usage==='REQUIRED_INPUT'&&resource.type!=='FUNCTION_GRAPH'&&(graphCount||/\b(?:gr[aá]fic[oa]|diagrama)\s+(?:siguiente|anterior|adjunt[oa])\b/i.test(prompt)))
      add('AUTHORING_MATERIAL_TYPE_MISMATCH',path+'.supportPlan','La consigna requiere una gráfica, pero el material tiene otro tipo. Configura el recurso adecuado.');
    if(resource?.type==='FUNCTION_GRAPH'&&graphCount===2&&resource.graph?.panels.length!==2)
      add('AUTHORING_GRAPH_PANEL_MISSING',path+'.supportPlan','Falta la gráfica B para comparar ambas curvas.');
    if(resource&&ItemSupportPlanSchema.safeParse(resource).success)
      findings.push(...authoringResourceMathFindings(auditAuthoringResourceMath({item,phase,path})));
  }
  for(const [pi,phase] of (config?.phases||[]).entries())if(phase.supportPlan?.questionIds?.some((id:string)=>!phase.items?.some((item:any)=>item.id===id)))
    add('AUTHORING_MATERIAL_REFERENCE_INVALID',`phases[${pi}].supportPlan`,'El material compartido apunta a una pregunta inexistente.');
  return findings;
}

/**
 * Integrity gate for a scoped authoring patch. A selective operation must fix
 * every integrity finding inside its destination and must not introduce new
 * findings elsewhere. Pre-existing findings outside the destination remain
 * visible to review/publication and do not prevent incremental draft repair.
 */
export function authoringIntegrityDeltaFindings(
  beforeConfig:any,
  afterConfig:any,
  target:{scope:string;targetPhaseIndex?:number|null;itemAction?:'ADD'|'REPLACE';targetItemId?:string|null},
):AuthoringDiagnostic[]{
  const after=authoringIntegrityFindings(afterConfig);
  if(target.scope==='FULL')return after;

  const baseline=new Set(authoringIntegrityFindings(beforeConfig)
    .map(f=>`${f.code}|${f.severity}|${f.path}`));
  const newlyIntroduced=after.filter(f=>!baseline.has(`${f.code}|${f.severity}|${f.path}`));
  const phaseIndex=target.targetPhaseIndex==null?undefined:Number(target.targetPhaseIndex);
  let destinationPrefix:string|undefined;
  if(target.scope==='PHASES'&&phaseIndex!==undefined){
    destinationPrefix=`phases[${phaseIndex}]`;
  }else if(target.scope==='ITEM'&&phaseIndex!==undefined){
    const phase=afterConfig?.phases?.[phaseIndex];
    let itemIndex=-1;
    if(target.itemAction==='REPLACE'&&target.targetItemId){
      itemIndex=(phase?.items||[]).findIndex((item:any)=>item?.id===target.targetItemId);
    }else if(target.itemAction==='ADD'){
      itemIndex=(phase?.items||[]).length-1;
    }
    // Fail closed when the requested destination cannot be identified.
    if(itemIndex<0)return after;
    destinationPrefix=`phases[${phaseIndex}].items[${itemIndex}]`;
  }
  const destination=destinationPrefix
    ?after.filter(f=>f.path===destinationPrefix||f.path.startsWith(`${destinationPrefix}.`))
    :[];
  const selected=new Map<string,AuthoringDiagnostic>();
  for(const finding of [...newlyIntroduced,...destination])
    selected.set(`${finding.code}|${finding.severity}|${finding.path}`,finding);
  return [...selected.values()];
}

function supportDecisionExists(phase: any, item: any): boolean {
  const spec = item?.assessmentSpec || {};
  const explicit = item?.supportPlan ?? spec.supportPlan;
  const mode = item?.supportPlanMode ?? spec.supportPlanMode
    ?? (explicit ? (explicit.type === 'NONE' ? 'NONE' : 'CUSTOM') : 'INHERIT');
  if (mode === 'NONE') return true;
  if (mode === 'CUSTOM') return Boolean(resolveItemSupportPlan(phase, item));
  const shared = phase?.supportPlan;
  return Boolean(shared?.questionIds?.includes(item?.id) && resolveItemSupportPlan(phase, item));
}

function hasExplicitSourceDependency(config: any): boolean {
  return (config?.phases || []).some((phase: any) => (phase?.items || []).some((item: any) =>
    item?.requiresKnowledgeSources === true || item?.assessmentSpec?.requiresKnowledgeSources === true
      || (Array.isArray(item?.requiredKnowledgeSourceIds) && item.requiredKnowledgeSourceIds.length > 0)));
}

/** Cheap, deterministic checks shared by authoring, review, and publication. */
export function diagnoseWorkshopAuthoring(configInput: unknown, titleInput?: unknown, stage:'EDIT'|'ACCEPTANCE'='EDIT'): AuthoringDiagnostics {
  const config = configInput && typeof configInput === 'object' && !Array.isArray(configInput)
    ? configInput as Record<string, any> : {};
  const contentFindings = stage==='ACCEPTANCE'?authoringIntegrityFindings(config):authoringContentFindings(config);
  const findings: AuthoringDiagnostic[] = [...contentFindings];
  const pending: string[] = [];
  const title = text(titleInput ?? config.title);
  const objective = text(config.objective);
  const phases = Array.isArray(config.phases) ? config.phases : [];
  const items = phases.flatMap((phase: any) => Array.isArray(phase?.items)
    ? phase.items.map((item: any) => ({ phase, item })) : []);
  const rubric = Array.isArray(config.rubricCriteria) ? config.rubricCriteria : [];

  if (!title) pending.push('Título');
  if (!objective) {
    pending.push('Objetivo');
    findings.push({ code: 'OBJECTIVE_MISSING', severity: 'WARN', path: 'objective',
      message: 'Define qué podrá hacer el estudiante al terminar el taller.', action: 'Completar objetivo' });
  } else if (!rubric.length || !items.length) {
    findings.push({ code: 'OBJECTIVE_EVIDENCE_NOT_LINKED', severity: 'WARN', path: 'objective',
      message: 'Falta comprobar cómo las preguntas y la rúbrica recogerán evidencia del objetivo.', action: 'Revisar objetivo, preguntas y rúbrica' });
  }

  if (!phases.length || !items.length || contentFindings.length) pending.push('Preguntas');
  if (!rubric.length) pending.push('Rúbrica');
  if (rubric.length && items.length) {
    const covered = new Set<string>();
    for (const { item } of items) {
      for (const id of item?.curriculum?.criterionIds || []) covered.add(String(id));
      for (const requirement of item?.assessmentSpec?.requirements || []) {
        if (requirement?.criterionId) covered.add(String(requirement.criterionId));
      }
    }
    const uncovered = rubric.filter((criterion: any) => criterion?.id && !covered.has(String(criterion.id)));
    if (uncovered.length) findings.push({ code: 'RUBRIC_CRITERION_UNCOVERED', severity: 'WARN', path: 'rubricCriteria',
      message: `${uncovered.length} criterio(s) de la rúbrica no están vinculados a preguntas.`, action: 'Vincular criterios con preguntas' });
  }

  const hasDemandContract=phases.some((p:any)=>(p?.items||[]).some((i:any)=>i?.activityPlan?.responseDemand));
  if(Number(config.pedagogicalDesignVersion)>=1||hasDemandContract||config.pedagogicalReview){
    const activityIds=new Set<string>();const completedIds=new Set<string>();
    for(const [pi,phase] of phases.entries())for(const [ii,item] of (phase?.items||[]).entries()){
      const plan=item?.activityPlan;const path=`phases[${pi}].items[${ii}]`;
      if(Number(config.pedagogicalDesignVersion||0)<1&&!plan?.responseDemand)continue;
      if(Number(config.pedagogicalDesignVersion)>=2||plan?.responseDemand)for(const message of activityDemandIssues(item))findings.push({code:'ACTIVITY_DEMAND_MISMATCH',severity:'ERROR',path,message,action:'Alinear la exigencia y los requisitos antes de publicar'});
      if(!plan?.activityId||!Array.isArray(plan.evidenceUnits)||!plan.evidenceUnits.length||!Array.isArray(plan.criterionIds)||!plan.criterionIds.length){
        findings.push({code:'ACTIVITY_PLAN_MISSING',severity:'ERROR',path,message:'La pregunta no conserva su ficha de objetivo, evidencia y criterio generada antes de la consigna.',action:'Completar o regenerar el plan de esta actividad'});continue;
      }
      if(activityIds.has(plan.activityId))findings.push({code:'ACTIVITY_PLAN_ID_DUPLICATE',severity:'ERROR',path,message:'Dos preguntas comparten el mismo ID de actividad.',action:'Revisar el plan de actividades'});
      activityIds.add(plan.activityId);
      if((plan.prerequisiteActivityIds||[]).some((id:string)=>!completedIds.has(id)))findings.push({code:'ACTIVITY_PREREQUISITE_INVALID',severity:'ERROR',path,message:'La actividad depende de un producto que todavía no aparece en la secuencia.',action:'Ordenar o ajustar las dependencias'});
      const allowedEvidence=new Set(plan.evidenceUnits.map((unit:any)=>String(unit.id)));
      const requirements=item?.assessmentSpec?.requirements||[];
      if(requirements.some((row:any)=>!plan.criterionIds.includes(row.criterionId)||!row.evidenceIds?.length||row.evidenceIds.some((id:string)=>!allowedEvidence.has(id))))
        findings.push({code:'ASSESSMENT_EXCEEDS_ACTIVITY_PLAN',severity:'ERROR',path,message:'La evaluación pide un criterio o una evidencia que no fue asignada a esta actividad.',action:'Alinear la rúbrica local con la consigna'});
      const selected=Array.isArray(item?.curriculum?.criterionIds)?item.curriculum.criterionIds:[];
      if(selected.length!==plan.criterionIds.length||selected.some((id:string)=>!plan.criterionIds.includes(id)))
        findings.push({code:'ACTIVITY_CRITERIA_MAPPING_MISMATCH',severity:'ERROR',path,message:'Los criterios vinculados a la pregunta no coinciden con su plan previo.',action:'Revisar la asignación curricular'});
      completedIds.add(plan.activityId);
    }
    for(const issue of config.pedagogicalReview?.issues||[])findings.push({code:String(issue.code||'PEDAGOGICAL_REVIEW'),
      severity:issue.severity==='BLOCKER'?'ERROR':'WARN',path:String(issue.path||'workshop'),message:String(issue.message||'Revisa la coherencia pedagógica de la propuesta.'),action:issue.action});
    if(config.pedagogicalReview?.status==='PARTIAL')findings.push({code:'PEDAGOGICAL_REVIEW_PARTIAL',severity:'ERROR',path:'pedagogicalReview',
      message:'Solo se revisaron el fragmento y sus dependencias. Quedan preguntas pendientes y la revisión cruzada del taller; la publicación está bloqueada.',action:'Corregir los pendientes y ejecutar la revisión global'});
    if(config.pedagogicalReview?.status==='BLOCKED'&&!findings.some(f=>f.code==='PEDAGOGICAL_REVIEW_BLOCKED'))
      findings.push({code:'PEDAGOGICAL_REVIEW_BLOCKED',severity:'ERROR',path:'pedagogicalReview',message:'La revisión detectó contradicciones entre plan, pregunta y evaluación.',action:'Resolver las observaciones antes de publicar'});
    if(!config.pedagogicalReview)findings.push({code:'PEDAGOGICAL_REVIEW_PENDING',severity:'WARN',path:'pedagogicalReview',message:'La coherencia semántica de la propuesta aún no tiene revisión registrada.',action:'Ejecutar revisión pedagógica'});
    if((Number(config.pedagogicalDesignVersion)>=2||hasDemandContract||config.pedagogicalReview)&&(!config.pedagogicalReview?.contentHash||config.pedagogicalReview.contentHash!==pedagogicalContentHash(config)))
      findings.push({code:'PEDAGOGICAL_REVIEW_STALE',severity:'ERROR',path:'pedagogicalReview',message:'La revisión pedagógica no corresponde al contenido actual.',action:'Revisar la coherencia del contenido guardado'});
  }

  const knowledgeMode = config.knowledgeMode || (config.knowledgeSourceIds?.length ? 'HYBRID' : 'AI_ONLY');
  const sourceIds = Array.isArray(config.knowledgeSourceIds) ? config.knowledgeSourceIds : [];
  const sourceRequired = knowledgeMode === 'STRICT_DOCS' || hasExplicitSourceDependency(config);
  if (sourceRequired && !sourceIds.length) {
    pending.push('Fuentes autorizadas');
    findings.push({ code: 'KNOWLEDGE_SOURCE_REQUIRED', severity: knowledgeMode === 'STRICT_DOCS' ? 'ERROR' : 'WARN',
      path: 'knowledgeSourceIds', message: knowledgeMode === 'STRICT_DOCS'
        ? 'El modo Solo documentos requiere fuentes autorizadas para que el tutor pueda continuar.'
        : 'Una o más preguntas dependen de documentos, pero no tienen fuentes autorizadas asociadas.',
      action: 'Asociar fuentes autorizadas' });
  }

  const undecidedSupports: string[] = [];
  const missingRequiredSupport: string[] = [];
  for (const { phase, item } of items) {
    if (!supportDecisionExists(phase, item)) undecidedSupports.push(String(item?.id || 'pregunta'));
    const prompt = `${text(item?.question)} ${text(item?.scenario)}`;
    if ((graphInputs(item)||/\b(?:tabla|gr[aá]fico|mapa|matriz|diagrama)\s+(?:siguiente|anterior|adjunt[oa]|de abajo|de arriba)\b/i.test(prompt))
      && !resolveItemSupportPlan(phase, item)) missingRequiredSupport.push(String(item?.id || 'pregunta'));
  }
  if (undecidedSupports.length) pending.push('Decisión de apoyos visuales por pregunta');
  if (missingRequiredSupport.length) findings.push({ code: 'VISUAL_SUPPORT_REFERENCED_BUT_MISSING', severity: 'WARN',
    path: `phases.items[${missingRequiredSupport[0]}].supportPlan`,
    message: 'La consigna remite a un recurso visual que no está configurado para esa pregunta.', action: 'Configurar el recurso o ajustar la consigna' });
  // An explicit legacy description counts as a teacher decision for completion, but it is not
  // treated as an executable student-facing resource.
  const visualStyle = text(config.visualStyle);
  const legacySupport = phases.some((phase: any) => text(phase?.legacySupportDescription || phase?.supportDescription));
  if (!items.length && !visualStyle && !legacySupport) pending.push('Apoyos visuales');

  const placeholders = items.filter(({ item }: any) => /\b(?:caso|fuentes?|t[ií]tulo|escenario)\s+(?:concreto\s+)?est[aá] por definir\b|\bpor definir por el docente\b/i
    .test(`${text(item?.scenario)} ${text(item?.question)}`));
  if (placeholders.length && items.length > placeholders.length) findings.push({ code: 'AUTHORING_CONTEXT_TRANSITION_REVIEW', severity: 'WARN',
    path: `phases.items[${String(placeholders[0].item?.id || 'unknown')}]`,
    message: 'Algunas preguntas dejan el caso abierto y otras usan un caso concreto. Confirma que el cambio de contexto esté explicado al estudiante.',
    action: 'Revisar continuidad entre fases' });

  return { ruleVersion: AUTHORING_DIAGNOSTICS_VERSION, findings, pending: [...new Set(pending)] };
}
