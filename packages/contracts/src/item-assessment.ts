import {FunctionGraphSchema,graphGuidance,graphScene,graphInputs,type GraphScene} from './function-graph.js';
import { z } from 'zod';
import { resolveResponseDemand } from './response-demand.js';
import { MathNumericAcceptanceSchema } from './math-normalization.js';

/** Stable IDs of earlier same-learner responses that may clarify references in this item. */
export const ItemContextDependencyIdsSchema=z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(6)
  .refine(ids=>new Set(ids).size===ids.length,'Las dependencias de contexto deben ser únicas.');

/** Public labels describe the requested work; private descriptions define acceptance. */
export const ItemAssessmentSpecV2Schema = z.object({
  version: z.literal(2),
  responseType: z.enum(['OPEN_TEXT', 'CHOICE_WITH_REASON', 'STRUCTURED_ROWS']),
  evidencePolicy: z.enum(['NONE', 'PARAPHRASE_ALLOWED', 'LITERAL_REQUIRED']),
  options: z.array(z.string().trim().min(1).max(20)).max(12).optional(),
  requirements: z.array(z.object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
    criterionId: z.string().min(1).max(64),
    label: z.string().trim().min(1).max(180),
    description: z.string().trim().min(1).max(1800),
    kind: z.enum(['CONTENT', 'CHOICE', 'EVIDENCE', 'NEUTRAL_QUESTION']).default('CONTENT'),
    hints: z.array(z.string().trim().min(1).max(900)).max(3).optional()
  }).strict()).min(1).max(12),
  responseFormat: z.object({
    rows: z.array(z.string().trim().min(1).max(80)).min(1).max(12),
    columns: z.array(z.string().trim().min(1).max(80)).min(1).max(4)
  }).strict().optional()
}).strict().superRefine((spec, ctx) => {
  if (new Set(spec.requirements.map(r => r.id)).size !== spec.requirements.length)
    ctx.addIssue({code:'custom',message:'Los requisitos deben tener identificadores únicos.'});
  if (spec.responseType === 'CHOICE_WITH_REASON' && !spec.options?.length)
    ctx.addIssue({code:'custom',message:'Configura las opciones de respuesta.'});
  if (spec.responseType === 'STRUCTURED_ROWS' && !spec.responseFormat)
    ctx.addIssue({code:'custom',message:'Configura las filas y columnas solicitadas.'});
});

/** Assessment rules are data for the generic evaluator, never executable prompt fragments. */
export const AssessmentRuleSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  appliesTo:z.array(z.enum(['PRODUCT','JUSTIFICATION','SUPPORT','PROCEDURE'])).min(1).optional(),
  text:z.string().trim().min(8).max(1200)
}).strict();

/** A method list is binding; examples are illustrative and never restrict valid work. */
export const AssessmentMethodPolicySchema=z.object({
  mode:z.enum(['ANY_VALID','RESTRICTED']),
  allowedMethods:z.array(z.string().trim().min(2).max(180)).min(1).max(8).optional(),
  examples:z.array(z.string().trim().min(2).max(180)).max(8).default([])
}).strict().superRefine((policy,ctx)=>{
  if(policy.mode==='RESTRICTED'&&!policy.allowedMethods?.length)
    ctx.addIssue({code:'custom',path:['allowedMethods'],message:'Una política restringida requiere al menos un método permitido.'});
  if(policy.mode==='ANY_VALID'&&policy.allowedMethods?.length)
    ctx.addIssue({code:'custom',path:['allowedMethods'],message:'En método libre, registra orientaciones como examples; no limites los métodos permitidos.'});
  const normalize=(value:string)=>value.normalize('NFKC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  for(const key of ['allowedMethods','examples'] as const){
    const rows=policy[key]||[],normalized=rows.map(normalize);
    if(new Set(normalized).size!==normalized.length)
      ctx.addIssue({code:'custom',path:[key],message:'No repitas métodos ni ejemplos.'});
  }
});

export const AssessmentBehaviorSchema=z.object({
  evidencePolicy:z.enum(['NONE','PARAPHRASE_ALLOWED','LITERAL_REQUIRED']).optional(),
  inference:z.enum(['EXPLICIT_ONLY','SUPPORTED','SUPPORTED_AND_MARKED']).optional(),
  evidencePlacement:z.enum(['EMBEDDED_ALLOWED','SEPARATE_REQUIRED']).optional(),
  evidenceReuse:z.enum(['ALLOW_REUSE','REQUIRE_DISTINCT']).optional(),
  allowExplicitAbsence:z.boolean().optional(),
  minimumDistinctEvidence:z.number().int().min(0).max(6).optional()
}).strict();

export const SupportHintSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  level:z.number().int().min(1).max(3),
  strategy:z.enum(['GUIDED_QUESTION','ANALOGOUS_EXAMPLE','BREAKDOWN','REFLECTION']),
  text:z.string().trim().min(12).max(1200),
  /** Explicit scoring scope; absent or empty means the hint is pedagogical, not score-bearing. */
  targetComponentIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(12).optional(),
  status:z.enum(['DRAFT','REVIEWED']).default('DRAFT')
}).strict();

const ItemSupportPlanObjectSchema=z.object({
  graph:FunctionGraphSchema.optional(),
  type:z.enum(['NONE','FUNCTION_GRAPH','TABLE','TEXT','SEQUENCE','RESPONSE_ORGANIZER','ANALOGOUS_EXAMPLE']).default('NONE'),
  usage:z.enum(['SCAFFOLD','REQUIRED_INPUT']).optional(),
  values:z.array(z.array(z.string().trim().min(1).max(400)).max(6)).max(8).optional(),
  numericAcceptance:MathNumericAcceptanceSchema.optional(),
  trigger:z.enum(['ON_REQUEST','INITIAL','WHEN_STUCK']).default('ON_REQUEST'),
  title:z.string().trim().max(120).optional(),
  content:z.string().trim().max(1200).optional(),
  rows:z.array(z.string().trim().min(1).max(100)).max(8).default([]),
  columns:z.array(z.string().trim().min(1).max(80)).max(6).default([]),
  altText:z.string().trim().max(300).optional(),
  reviewed:z.boolean().default(false)
}).strict();
export const ItemSupportPlanSchema=ItemSupportPlanObjectSchema.superRefine((plan,ctx)=>{
  if((plan.type==='FUNCTION_GRAPH')!==!!plan.graph)
    ctx.addIssue({code:'custom',path:['graph'],message:'Incluye una especificación válida solo para una gráfica de función.'});
  if(plan.graph&&(plan.rows.length||plan.columns.length))ctx.addIssue({code:'custom',path:['rows'],message:'Las gráficas no llevan filas o columnas.'});
  if(plan.numericAcceptance&&plan.type!=='TABLE')ctx.addIssue({code:'custom',path:['numericAcceptance'],message:'La aceptación numérica del recurso requiere TABLE.'});
  if(plan.type==='TABLE'&&(!plan.rows.length||!plan.columns.length))
    ctx.addIssue({code:'custom',path:[!plan.rows.length?'rows':'columns'],message:'La tabla requiere filas y columnas.'});
  if(plan.values&&(plan.type!=='TABLE'||plan.values.length!==plan.rows.length||plan.values.some(row=>row.length!==plan.columns.length)))
    ctx.addIssue({code:'custom',path:['values'],message:'Los valores deben corresponder a cada fila y columna de la tabla.'});
  if(plan.usage==='REQUIRED_INPUT'){
    if(plan.trigger!=='INITIAL')ctx.addIssue({code:'custom',path:['trigger'],message:'El material requerido debe ser visible desde el inicio.'});
    if(!['TABLE','TEXT','FUNCTION_GRAPH'].includes(plan.type))ctx.addIssue({code:'custom',path:['type'],message:'Material requerido: utiliza una gráfica, texto o tabla de datos materializados; el organizador no sustituye datos de entrada.'});
    if(plan.type==='TABLE'&&(!plan.values?.length||plan.values.length!==plan.rows.length||plan.values.some(row=>row.length!==plan.columns.length)))
      ctx.addIssue({code:'custom',path:['values'],message:'La tabla de datos requiere valores para todas sus celdas.'});
    if(plan.type==='TEXT'&&!plan.content?.trim())ctx.addIssue({code:'custom',path:['content'],message:'El material de texto requiere contenido.'});
  }
});

/** Compact prompt projection of the actual Zod fields. Unsupported schema changes fail closed. */
function supportFieldFormat(schema:z.ZodTypeAny):any {
  if(schema instanceof z.ZodDefault)return {...supportFieldFormat(schema.removeDefault()),default:schema.parse(undefined)};
  if(schema instanceof z.ZodOptional)return {...supportFieldFormat(schema.unwrap()),optional:true};
  if(schema instanceof z.ZodEnum)return {enum:schema.options};
  if(schema instanceof z.ZodString)return {type:'string',minLength:schema.minLength,maxLength:schema.maxLength};
  if(schema instanceof z.ZodArray)return {type:'array',items:supportFieldFormat(schema.element),maxItems:schema._def.maxLength?.value};
  if(schema instanceof z.ZodBoolean)return {type:'boolean'};
  if(schema instanceof z.ZodEffects)return supportFieldFormat(schema.innerType());
  if(schema instanceof z.ZodObject)return {type:'object',fields:Object.fromEntries(Object.entries(schema.shape).map(([key,value])=>[key,supportFieldFormat(value as z.ZodTypeAny)]))};
  if(schema instanceof z.ZodNumber)return {type:schema.isInt?'integer':'number',minimum:schema.minValue,maximum:schema.maxValue};
  throw new Error('Unsupported supportPlan prompt field schema');
}
export function itemSupportPlanFormatGuidance():string {
  const fields=Object.fromEntries(Object.entries(ItemSupportPlanObjectSchema.shape).filter(([k])=>k!=='graph').map(([key,schema])=>[key,supportFieldFormat(schema)]));
  const table=ItemSupportPlanSchema.parse({type:'TABLE',usage:'REQUIRED_INPUT',trigger:'INITIAL',rows:['Caso A'],columns:['Dato'],values:[['4']],reviewed:false});
  const text=ItemSupportPlanSchema.parse({type:'TEXT',usage:'REQUIRED_INPUT',trigger:'INITIAL',content:'Datos concretos necesarios para la actividad.',reviewed:false});
  const graph=ItemSupportPlanSchema.parse({type:'FUNCTION_GRAPH',usage:'REQUIRED_INPUT',trigger:'INITIAL',graph:{version:1,panels:[
    {id:'A',family:'QUADRATIC',parameters:{a:2,h:0,k:-1},x:{min:-3,max:3,step:1},y:{min:-2,max:6,step:1},altText:'Curva continua con marcas unitarias.'}
  ]}});
  return [`Contrato supportPlan derivado (campos exclusivos): ${JSON.stringify(fields)}`,
    'type debe ser explícito. rows son etiquetas de fila, columns etiquetas de columna; values contiene las celdas, una por fila/columna. TASK_DATA exige REQUIRED_INPUT e INITIAL, TABLE con todas sus celdas, TEXT con contenido o FUNCTION_GRAPH con graph. No uses kind, description ni matrices en rows. numericAcceptance solo declara tolerancia/precisión autorizada de la tabla, nunca la amplíes para ocultar errores; decimalPlaces o significantDigits exige roundingMode. No marques reviewed=true. Los ejemplos ilustran formato, no datos para copiar.',
    graphGuidance,`Ejemplo FUNCTION_GRAPH validado: ${JSON.stringify(graph)}`,
    `Ejemplo TABLE validado: ${JSON.stringify(table)}`,`Ejemplo TEXT validado: ${JSON.stringify(text)}`].join('\n');
}
/** A phase-level visual aid is shared only with the explicitly selected item ids. */
export const PhaseSupportPlanSchema=z.object({
  questionIds:z.array(z.string().min(1).max(64)).min(1).max(48),
  plan:ItemSupportPlanSchema
}).strict().superRefine((value,ctx)=>{
  if(new Set(value.questionIds).size!==value.questionIds.length)
    ctx.addIssue({code:'custom',message:'Selecciona cada pregunta de la fase una sola vez.'});
  if(value.plan.type==='TABLE'&&(!value.plan.rows.length||!value.plan.columns.length))
    ctx.addIssue({code:'custom',message:'La tabla de apoyo requiere filas y columnas.'});
});

const RequirementV3Schema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  criterionId:z.string().min(1).max(64),
  label:z.string().trim().min(1).max(180),
  description:z.string().trim().min(1).max(1800),
  /** Evidence unit IDs from the pre-question activity plan; optional for legacy workshops. */
  evidenceIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).max(6).optional(),
  kind:z.enum(['CONTENT','CHOICE','EVIDENCE','NEUTRAL_QUESTION']).default('CONTENT'),
  demandRole:z.enum(['PRODUCT','JUSTIFICATION','SUPPORT','PROCEDURE']).optional(),
  hints:z.array(z.string().trim().min(1).max(900)).max(3).optional(),
  rules:z.array(AssessmentRuleSchema).max(12).default([]),
  behavior:AssessmentBehaviorSchema.default({}),
  supportGuidance:z.string().trim().min(8).max(900).optional(),
  supportHints:z.array(SupportHintSchema).max(3).default([])
}).strict().superRefine((requirement,ctx)=>{
  if(new Set(requirement.rules.map(rule=>rule.id)).size!==requirement.rules.length)
    ctx.addIssue({code:'custom',message:'Las reglas deben tener identificadores únicos por requisito.'});
  if(new Set(requirement.supportHints.map(hint=>hint.id)).size!==requirement.supportHints.length)
    ctx.addIssue({code:'custom',message:'Las pistas deben tener identificadores únicos por requisito.'});
  if(new Set(requirement.supportHints.map(hint=>hint.level)).size!==requirement.supportHints.length)
    ctx.addIssue({code:'custom',message:'Cada nivel debe tener como máximo una pista por requisito.'});
});

const ItemAssessmentSpecV3BaseSchema=z.object({
  version:z.literal(3),
  responseType:z.enum(['OPEN_TEXT','CHOICE_WITH_REASON','STRUCTURED_ROWS']),
  evidencePolicy:z.enum(['NONE','PARAPHRASE_ALLOWED','LITERAL_REQUIRED']),
  options:z.array(z.string().trim().min(1).max(300)).max(12).optional(),
  requirements:z.array(RequirementV3Schema).min(1).max(12),
  responseFormat:z.object({
    rows:z.array(z.string().trim().min(1).max(80)).min(1).max(12),
    columns:z.array(z.string().trim().min(1).max(80)).min(1).max(4)
  }).strict().optional(),
  rules:z.array(AssessmentRuleSchema).max(16).default([]),
  behavior:AssessmentBehaviorSchema.default({}),
  supportGuidance:z.string().trim().min(8).max(1200).optional(),
  methodPolicy:AssessmentMethodPolicySchema.optional(),
  supportHints:z.array(SupportHintSchema).max(3).default([]),
  supportPlan:ItemSupportPlanSchema.optional(),
  /** INHERIT permits a selected phase resource; NONE explicitly suppresses it. */
  supportPlanMode:z.enum(['INHERIT','CUSTOM','NONE']).optional()
}).strict();
function validateV3AssessmentSpec(spec:any,ctx:z.RefinementCtx){
  if(new Set(spec.requirements.map((requirement:any)=>requirement.id)).size!==spec.requirements.length)
    ctx.addIssue({code:'custom',message:'Los requisitos deben tener identificadores únicos.'});
  if(new Set(spec.rules.map((rule:any)=>rule.id)).size!==spec.rules.length)
    ctx.addIssue({code:'custom',message:'Las reglas deben tener identificadores únicos por pregunta.'});
  if(new Set(spec.supportHints.map((hint:any)=>hint.id)).size!==spec.supportHints.length)
    ctx.addIssue({code:'custom',message:'Las pistas deben tener identificadores únicos por pregunta.'});
  if(new Set(spec.supportHints.map((hint:any)=>hint.level)).size!==spec.supportHints.length)
    ctx.addIssue({code:'custom',message:'Cada nivel debe tener como máximo una pista general por pregunta.'});
  if(spec.responseType==='CHOICE_WITH_REASON'&&!spec.options?.length)
    ctx.addIssue({code:'custom',message:'Configura las opciones de respuesta.'});
  if(spec.responseType==='STRUCTURED_ROWS'&&!spec.responseFormat)
    ctx.addIssue({code:'custom',message:'Configura las filas y columnas solicitadas.'});
  if(spec.methodPolicy?.mode==='RESTRICTED'&&!spec.requirements.some((requirement:any)=>requirement.demandRole==='PROCEDURE'
    ||requirement.rules.some((rule:any)=>rule.appliesTo?.includes('PROCEDURE'))))
    ctx.addIssue({code:'custom',path:['methodPolicy'],message:'Una restricción de método debe vincularse con un requisito explícito de procedimiento.'});
  if(spec.supportPlan?.type==='TABLE'&&(!spec.supportPlan.columns.length||!spec.supportPlan.rows.length))
    ctx.addIssue({code:'custom',message:'La tabla de apoyo requiere filas y columnas.'});
  if(spec.supportPlanMode==='CUSTOM'&&(!spec.supportPlan||spec.supportPlan.type==='NONE'))
    ctx.addIssue({code:'custom',message:'Configura el apoyo personalizado o selecciona heredar el apoyo de la fase.'});
}
export const ItemAssessmentSpecV3Schema=ItemAssessmentSpecV3BaseSchema.superRefine(validateV3AssessmentSpec);

const ComponentLevelSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  achievementBps:z.number().int().min(0).max(10000),
  label:z.string().trim().min(1).max(100),
  descriptor:z.string().trim().min(8).max(900)
}).strict();
const ScoringComponentSchema=z.object({
  id:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  label:z.string().trim().min(1).max(180),
  criterionId:z.string().min(1).max(64),
  /** Explicit evidence attribution; item-wide curriculum mappings are not mastery evidence. */
  competencyIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  learningObjectiveIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  conceptIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  curriculumCriterionIds:z.array(z.string().trim().min(1).max(64)).max(24).default([]),
  weightBps:z.number().int().min(1).max(10000),
  requirementIds:z.array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/)).min(1).max(12),
  /** Optional math scope. Missing preserves behavior for existing V4 assessments. */
  mathRole:z.enum(['RESULT','PROCESS','EXPLANATION']).optional(),
  levels:z.array(ComponentLevelSchema).min(2).max(8),
  defaultPartialLevelId:z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  helpPenalty:z.enum(['APPLY_POLICY','NO_DISCOUNT']).default('APPLY_POLICY')
}).strict();
const ComponentScoringSchema=z.object({
  version:z.literal(1),
  components:z.array(ScoringComponentSchema).min(1).max(12)
}).strict();

export const ItemAssessmentSpecV4Schema=ItemAssessmentSpecV3BaseSchema.extend({
  version:z.literal(4),
  componentScoring:ComponentScoringSchema
}).strict().superRefine((spec,ctx)=>{
  validateV3AssessmentSpec(spec,ctx);
  const componentIds=spec.componentScoring.components.map(c=>c.id);
  if(new Set(componentIds).size!==componentIds.length)ctx.addIssue({code:'custom',message:'Los componentes deben tener IDs únicos.'});
  if(spec.componentScoring.components.reduce((sum,c)=>sum+c.weightBps,0)!==10000)
    ctx.addIssue({code:'custom',message:'Los pesos de los componentes deben sumar 10000 puntos básicos.'});
  const assignments:string[]=[];
  for(const component of spec.componentScoring.components){
    for(const key of ['competencyIds','learningObjectiveIds','conceptIds','curriculumCriterionIds'] as const)
      if(new Set(component[key]).size!==component[key].length)ctx.addIssue({code:'custom',message:`Las referencias curriculares de ${component.label} no deben repetirse.`});
    const levels=component.levels;
    if(new Set(levels.map(level=>level.id)).size!==levels.length
      ||levels[0]?.achievementBps!==0||levels.at(-1)?.achievementBps!==10000
      ||levels.some((level,index)=>index>0&&level.achievementBps<=levels[index-1].achievementBps))
      ctx.addIssue({code:'custom',message:`Los niveles de ${component.label} deben ser únicos, crecientes y cubrir de 0 a 10000 puntos básicos.`});
    const partial=levels.find(level=>level.id===component.defaultPartialLevelId);
    if(!partial||partial.achievementBps<=0||partial.achievementBps>=10000)
      ctx.addIssue({code:'custom',message:`Configura un nivel parcial intermedio para ${component.label}.`});
    for(const requirementId of component.requirementIds){
      const source=spec.requirements.find(row=>row.id===requirementId);
      if(!source)ctx.addIssue({code:'custom',message:`El componente ${component.label} referencia un requisito inexistente.`});
      else if(source.criterionId!==component.criterionId)ctx.addIssue({code:'custom',message:`El componente ${component.label} debe usar el mismo criterio de sus requisitos.`});
      assignments.push(requirementId);
    }
  }
  if(spec.methodPolicy?.mode==='RESTRICTED'&&!spec.componentScoring.components.some(component=>component.mathRole==='PROCESS'
    &&component.requirementIds.some(id=>spec.requirements.find(requirement=>requirement.id===id)?.demandRole==='PROCEDURE')))
    ctx.addIssue({code:'custom',path:['methodPolicy'],message:'En V4, una restricción de método debe vincularse a un componente PROCESS y a un requisito PROCEDURE.'});
  if(new Set(assignments).size!==assignments.length||assignments.length!==spec.requirements.length
    ||spec.requirements.some(requirement=>!assignments.includes(requirement.id)))
    ctx.addIssue({code:'custom',message:'Cada requisito debe pertenecer exactamente a un componente calificable.'});
  const known=new Set(componentIds);
  const scopedHints=[...spec.supportHints,...spec.requirements.flatMap(r=>r.supportHints)];
  if(scopedHints.some(hint=>new Set(hint.targetComponentIds||[]).size!==(hint.targetComponentIds||[]).length
    ||(hint.targetComponentIds||[]).some(id=>!known.has(id))))
    ctx.addIssue({code:'custom',message:'Las pistas deben dirigir su alcance a componentes existentes, sin duplicados.'});
});

export const ItemAssessmentSpecSchema=z.union([ItemAssessmentSpecV2Schema,ItemAssessmentSpecV3Schema,ItemAssessmentSpecV4Schema]);
export type ItemAssessmentSpecV2=z.infer<typeof ItemAssessmentSpecV2Schema>;
export type ItemAssessmentSpecV3=z.infer<typeof ItemAssessmentSpecV3Schema>;
export type ItemAssessmentSpecV4=z.infer<typeof ItemAssessmentSpecV4Schema>;
export type ItemAssessmentSpec=z.infer<typeof ItemAssessmentSpecSchema>;
export type SupportHint=z.infer<typeof SupportHintSchema>;
export type ItemSupportPlan=z.infer<typeof ItemSupportPlanSchema>;
export type PhaseSupportPlan=z.infer<typeof PhaseSupportPlanSchema>;

/** Resolve visual scaffolding without changing evaluation, hint counts, or legacy stored configs. */
export function resolveRawItemSupportPlan(phase:any,item:any):unknown {
  const spec=item?.assessmentSpec||{};
  const explicitPlan=item?.supportPlan||spec.supportPlan;
  const mode=item?.supportPlanMode||spec.supportPlanMode||(explicitPlan?(explicitPlan.type==='NONE'?'NONE':'CUSTOM'):'INHERIT');
  if(mode==='NONE')return undefined;
  const shared=phase?.supportPlan;
  const plan=mode==='CUSTOM'?explicitPlan:shared?.questionIds?.includes(item?.id)?shared.plan:undefined;
  return plan?.type==='NONE'?undefined:plan;
}

/** Public projection stays separate from raw authoring diagnostics. */
export function resolveItemSupportPlan(phase:any,item:any):ItemSupportPlan|undefined {
  const plan:any=resolveRawItemSupportPlan(phase,item);
  if(!plan?.type||plan.type==='NONE')return undefined;
  if(plan.type==='FUNCTION_GRAPH'){
    const parsed=ItemSupportPlanSchema.safeParse(plan);
    return parsed.success?parsed.data:undefined;
  }
  // Public allowlist: never return arbitrary assessment/answer fields from a stored resource.
  return Object.fromEntries(['type','usage','trigger','title','content','rows','columns','values','numericAcceptance','altText','reviewed']
    .filter(key=>plan[key]!==undefined).map(key=>[key,plan[key]])) as ItemSupportPlan;
}

export type PublicSupportPlan=Omit<ItemSupportPlan,'graph'>&{scene?:GraphScene};

/** Explicit projection for the student and the teacher's student preview. */
export function publicSupportPlan(phase:any,item:any):PublicSupportPlan|undefined {
  const plan=resolveItemSupportPlan(phase,item);
  if(plan?.type!=='FUNCTION_GRAPH')return plan;
  const parsed=ItemSupportPlanSchema.safeParse(resolveRawItemSupportPlan(phase,item));
  if(!parsed.success||!parsed.data.graph)return undefined;
  const {usage,trigger,title,content,graph}=parsed.data;
  let scene:GraphScene;
  try{scene=graphScene(graph);}catch{return undefined;}
  return {type:'FUNCTION_GRAPH',...(usage?{usage}:{}),trigger,...(title?{title}:{}),...(content?{content}:{}),scene,rows:[],columns:[],reviewed:false};
}

/** Only explicit, published requirements can stop an existing attempt. */
export function brokenGraphInput(phase:any,item:any):boolean{
  const raw:any=resolveRawItemSupportPlan(phase,item);
  const requirement=item?.activityPlan?.componentRequirements?.resource;
  if(!(raw?.type==='FUNCTION_GRAPH'&&raw.usage==='REQUIRED_INPUT')&&
    !(requirement?.type==='FUNCTION_GRAPH'&&requirement.required&&requirement.role==='TASK_DATA'))return false;
  const parsed=ItemSupportPlanSchema.safeParse(raw);
  if(parsed.success&&parsed.data.graph){try{graphScene(parsed.data.graph)}catch{return true}}
  return !parsed.success||parsed.data.usage!=='REQUIRED_INPUT'||!parsed.data.graph||
    parsed.data.graph.panels.length<graphInputs(item);
}

// Provide a compact description to the tutor, without serializing coordinates or the answer.
export function graphCase(config:any,item:any,scope:'VISIBLE'|'EVALUATION'='VISIBLE'):string{
  const text=String(item?.scenario||'');
  const phase=config?.phases?.find((p:any)=>p.items?.some((i:any)=>i===item||i.id&&i.id===item?.id));
  const source=phase?.items?.find((i:any)=>i.id&&i.id===item?.id)||item;
  const plan=resolveItemSupportPlan(phase,source);
  if(!plan?.graph)return text;
  if(scope==='EVALUATION')return text+'\n'+JSON.stringify({privateGraph:plan.graph,usage:plan.usage,axes:'viewport',instruction:'Usar solo para verificar. No revelar parámetros ni exigir métodos no solicitados.'});
  if(plan.usage!=='REQUIRED_INPUT')return text;
  const panels=plan.graph.panels.map(({id,x,y,altText,variable,unit})=>({id,x,y,altText,variable,unit}));
  return text+'\n'+JSON.stringify({visibleGraphPanels:panels,axes:'viewport'});
}

/** Structural v2 conversion. Existing acceptance prose and hint text remain data, never are guessed from topic names. */
function legacyStableId(prefix:string,source:string,index?:number):string {
  let hash=2166136261;for(const character of source)hash=Math.imul(hash^character.charCodeAt(0),16777619);
  return `${prefix}_${(hash>>>0).toString(36)}${index===undefined?'':`_${index+1}`}`;
}
export function upgradeItemAssessmentSpec(spec:ItemAssessmentSpecV2,legacyItemHints:string[]=[]):ItemAssessmentSpecV3 {
  const requirements=spec.requirements.map(requirement=>({
    id:requirement.id,criterionId:requirement.criterionId,label:requirement.label,
    description:'Aplica las reglas específicas visibles para este requisito.',kind:requirement.kind,
    rules:[{id:legacyStableId('legacy_rule',requirement.id),text:requirement.description}],behavior:{},
    supportHints:(requirement.hints||[]).map((text,index)=>({id:legacyStableId('legacy_hint',requirement.id,index),
      level:index+1,strategy:'REFLECTION' as const,text,status:'REVIEWED' as const}))
  }));
  return ItemAssessmentSpecV3Schema.parse({version:3,responseType:spec.responseType,evidencePolicy:spec.evidencePolicy,
    ...(spec.options?{options:spec.options}:{}),requirements,...(spec.responseFormat?{responseFormat:spec.responseFormat}:{}),
    rules:[],behavior:{},supportHints:legacyItemHints.map((text,index)=>({id:legacyStableId('legacy_item_hint',text,index),
      level:index+1,strategy:'REFLECTION' as const,text,status:'REVIEWED' as const}))});
}

export const AssessmentDefaultsSchema=z.object({
  behavior:AssessmentBehaviorSchema.default({}),
  rules:z.array(AssessmentRuleSchema).max(24).default([]),
  supportGuidance:z.string().trim().min(8).max(1200).optional()
}).strict();
export type AssessmentDefaults=z.infer<typeof AssessmentDefaultsSchema>;

/** Resolve generic, question, and requirement data without inferring a discipline or workshop type. */
export function resolvePedagogicalAssessment(config:any,item:any,requirementId?:string) {
  const spec=ItemAssessmentSpecSchema.parse(item.assessmentSpec);
  const requirement=spec.requirements.find((entry:any)=>entry.id===requirementId);
  const defaults=AssessmentDefaultsSchema.parse(config.assessmentDefaults||{});
  const legacy=spec.version===2;
  const v3=spec.version>=3?spec as ItemAssessmentSpecV3:undefined;
  const v3Requirement=requirement&&v3?requirement as ItemAssessmentSpecV3['requirements'][number]:undefined;
  const activityDemand=resolveResponseDemand(item);
  const demand=activityDemand&&v3Requirement?.demandRole?{...activityDemand,
    product:v3Requirement.demandRole==='PRODUCT'?v3Requirement.description:activityDemand.product,
    justification:v3Requirement.demandRole==='JUSTIFICATION'?activityDemand.justification:'NOT_REQUIRED' as const,
    support:v3Requirement.demandRole==='SUPPORT'?activityDemand.support:'NOT_REQUIRED' as const,
    procedure:v3Requirement.demandRole==='PROCEDURE'?activityDemand.procedure||'NOT_REQUIRED':'NOT_REQUIRED' as const}:activityDemand;
  const settings={
    evidencePolicy:spec.evidencePolicy,
    inference:'SUPPORTED' as const,
    evidencePlacement:'EMBEDDED_ALLOWED' as const,
    evidenceReuse:'ALLOW_REUSE' as const,
    allowExplicitAbsence:false,
    minimumDistinctEvidence:0,
    ...defaults.behavior,
    // Explicit item policy wins over a default only in the new, opted-in contract.
    ...(demand?{evidencePolicy:spec.evidencePolicy}:{}),
    ...(v3?.behavior||{}),
    ...(v3Requirement?.behavior||{})
  };
  if(demand&&demand.support!=='REQUIRED')Object.assign(settings,{evidencePolicy:'NONE',minimumDistinctEvidence:0,evidencePlacement:'EMBEDDED_ALLOWED',evidenceReuse:'ALLOW_REUSE'});
  const allRules=[...defaults.rules,...(v3?.rules||[]),...(v3Requirement?.rules||[])];
  const rules=allRules.filter(rule=>!demand||!rule.appliesTo||rule.appliesTo.some(role=>role==='PRODUCT'||
    (role==='JUSTIFICATION'?demand.justification:role==='SUPPORT'?demand.support:demand.procedure)==='REQUIRED'));
  const supportGuidance=v3Requirement?.supportGuidance||v3?.supportGuidance||defaults.supportGuidance;
  const supportHints=v3Requirement?.supportHints||[];
  return {version:spec.version,legacy,settings,rules,supportGuidance,supportHints,requirement,...(demand?{responseDemand:demand}: {})};
}

export const DEFAULT_MAX_ATTEMPTS_PER_ITEM=8;
export const ResponsePolicySchema = z.object({
  version: z.literal(2),
  maxAttemptsPerItem: z.number().int().min(2).max(20).default(DEFAULT_MAX_ATTEMPTS_PER_ITEM),
  recommendHelpAfterAttempts: z.number().int().min(2).max(10).default(2),
  maxHelpDeliveries: z.number().int().min(0).max(3).default(3),
  afterHelpLimit: z.enum(['REVIEW_AND_CONTINUE','KEEP_REVISING']).default('REVIEW_AND_CONTINUE'),
  evidenceMode: z.enum(['CUMULATIVE', 'LATEST_ONLY']).default('CUMULATIVE')
}).strict();
export type ResponsePolicy = z.infer<typeof ResponsePolicySchema>;
export const ItemResponsePolicyOverrideSchema = z.object({
  maxAttemptsPerItem: z.number().int().min(2).max(20)
}).strict();
export type ItemResponsePolicyOverride = z.infer<typeof ItemResponsePolicyOverrideSchema>;
/** Resolve the immutable effective policy for one question; a missing policy stays legacy. */
export function resolveResponsePolicy(config:unknown,item?:unknown):ResponsePolicy|undefined {
  if(!config||typeof config!=='object'||Array.isArray(config))return undefined;
  const raw=(config as Record<string,any>).responsePolicy;
  if(!raw||raw.version!==2)return undefined;
  const policy=ResponsePolicySchema.parse(raw);
  if(!item||typeof item!=='object'||Array.isArray(item))return policy;
  const override=(item as Record<string,any>).responsePolicyOverride;
  if(override===undefined)return policy;
  const parsed=ItemResponsePolicyOverrideSchema.parse(override);
  return {...policy,maxAttemptsPerItem:parsed.maxAttemptsPerItem};
}
/**
 * Adaptive assessment specs carry an explicit, server-owned safe response policy
 * when older drafts predate the response-policy editor. The inferred value is
 * returned as metadata and is never written back to a draft or published version.
 */
export function resolveEffectiveResponsePolicy(config:unknown,item?:unknown):{policy:ResponsePolicy;source:'CONFIGURED'|'ASSESSMENT_SPEC_DEFAULT'}|undefined {
  const configured=resolveResponsePolicy(config,item);
  if(configured)return {policy:configured,source:'CONFIGURED'};
  if(!item||typeof item!=='object'||Array.isArray(item))return undefined;
  const version=(item as any).assessmentSpec?.version;
  if(version!==3&&version!==4)return undefined;
  return {policy:ResponsePolicySchema.parse({version:2}),source:'ASSESSMENT_SPEC_DEFAULT'};
}
export type AnswerDiagnosisStatus = 'CORRECT'|'PARTIAL'|'INCORRECT'|'NEEDS_CLARIFICATION'|'REVIEW_REQUIRED';
export interface AnswerDiagnosis {
  status: AnswerDiagnosisStatus;
  satisfiedRequirementIds: string[];
  missingRequirementIds: string[];
  misconceptionRequirementIds: string[];
  requirements: Array<{id:string;label:string;status:'MET'|'PARTIAL'|'MISSING'|'MISCONCEPTION';gap?:'NONE'|'IDEA'|'EVIDENCE'|'CONNECTION'|'CONTRADICTION'|'MEANING';achievementLevelId?:string}>;
  componentLevels?:Array<{componentId:string;levelId:string;achievementBps:number}>;
  feedback: string;
}
export type KnowledgeSourceRole = 'AUTHORING_GUIDANCE'|'COURSE_CONTENT'|'CASE'|'PRIVATE_REFERENCE';
