import {graphInputs} from './function-graph.js';
import {hasWorkshopGuidance} from './language.js';
import {z} from 'zod';
import {ItemSupportPlanSchema, resolveRawItemSupportPlan} from './item-assessment.js';

/** Intent only. States and validation receipts are always derived by the server. */
export const AuthoringComponentRequirementsSchema=z.object({
  version:z.literal(1),
  scenario:z.boolean(),
  initialGuidance:z.boolean(),
  hintsCount:z.number().int().min(0),
  resource:z.object({
    required:z.boolean(),
    type:z.enum(['ANY','TEXT','FUNCTION_GRAPH','TABLE','SEQUENCE','RESPONSE_ORGANIZER','ANALOGOUS_EXAMPLE']),
    role:z.enum(['TASK_DATA','GENERAL_RULE','ANALOGOUS_EXAMPLE'])
  }).strict()
}).strict().superRefine((requirements,ctx)=>{
  if(requirements.resource.required&&requirements.resource.role==='TASK_DATA'&&!['ANY','TEXT','FUNCTION_GRAPH','TABLE'].includes(requirements.resource.type))
    ctx.addIssue({code:'custom',path:['resource','type'],message:'Los datos de entrada requieren FUNCTION_GRAPH, TEXT o TABLE materializados; un organizador no los sustituye.'});
});
export type AuthoringComponentRequirements=z.infer<typeof AuthoringComponentRequirementsSchema>;
export type AuthoringComponentStage='DESIGN'|'QUESTION_ITEM'|'ITEM_ASSESSMENT'|'WORKSHOP_REVIEW';
export type AuthoringComponentState='NOT_REQUIRED'|'PLANNED'|'MISSING'|'GENERATED'|'VALIDATED'|'BLOCKED';
export interface AuthoringComponentRow {
  key:string;activityId:string;component:string;path:string;required:boolean;
  owner:'QUESTION_ITEM'|'ITEM_ASSESSMENT';dueStage:'QUESTION_ITEM'|'ITEM_ASSESSMENT';
  validationStage:'WORKSHOP_REVIEW';visibility:'PUBLIC'|'PRIVATE';role:string;
  state:AuthoringComponentState;code?:string;action?:'GENERATE_MISSING'|'REPAIR_EXISTING';
  failureKind?:'FORMAT';validationErrors?:{path:string;code:string;message:string}[];
}

/** Compatibility defaults for older plans; explicit intent is never silently relaxed. */
export function resolveAuthoringComponentRequirements(activity:any,maxHints:unknown=3):AuthoringComponentRequirements {
  return AuthoringComponentRequirementsSchema.parse(activity?.componentRequirements??{
    version:1,scenario:true,initialGuidance:false,hintsCount:maxHints??3,
    resource:{required:false,type:'ANY',role:'GENERAL_RULE'}
  });
}

/** Convert already-validated PLAN deferrals into durable delivery obligations. No content is invented. */
export function materializeAuthoringObligations(design:any,issues:any[]=[],maxHints:unknown=3):any {
  const next=structuredClone(design);
  for(const [pi,phase] of (next.phasePlan||[]).entries())for(const [ai,activity] of (phase.activities||[]).entries()){
    const requirements=resolveAuthoringComponentRequirements(activity,maxHints);
    for(const issue of issues){
      const root=`phasePlan[${pi}].activities[${ai}]`;
      if(!(issue.path===root||issue.path?.startsWith(root+'.'))||issue.planPreparation?.kind!=='FUTURE_MATERIALIZATION')continue;
      if(issue.planPreparation.supportKind==='RESOURCE')requirements.resource.required=true;
      else requirements.initialGuidance=true;
    }
    activity.componentRequirements=requirements;
  }
  return next;
}

const nonempty=(value:any)=>typeof value==='string'&&!!value.trim();
const stageOrder:Record<AuthoringComponentStage,number>={DESIGN:0,QUESTION_ITEM:1,ITEM_ASSESSMENT:2,WORKSHOP_REVIEW:3};

/** Presence/shape checks, not a second semantic evaluator. Never trust model-provided states. */
export function authoringComponentInventory(params:{activity:any;item?:any;phase?:any;stage:AuthoringComponentStage;path?:string;language?:unknown}):AuthoringComponentRow[]{
  const {activity,item={},phase={},stage,path='item'}=params;
  const requirements=resolveAuthoringComponentRequirements(activity);
  const graphCount=graphInputs(item);
  if(graphCount&&(!requirements.resource.required||requirements.resource.type==='ANY'))
    requirements.resource={required:true,type:'FUNCTION_GRAPH',role:'TASK_DATA'};
  const resource:any=resolveRawItemSupportPlan(phase,item);
  const parsedResource=ItemSupportPlanSchema.safeParse(resource);
  const resourceValid=parsedResource.success&&resource?.type!=='NONE'
    &&(requirements.resource.type==='ANY'||resource?.type===requirements.resource.type)
    &&(!graphCount||resource?.type==='FUNCTION_GRAPH'&&resource?.usage==='REQUIRED_INPUT'&&resource?.graph?.panels?.length>=graphCount)
    &&(resource?.type==='TABLE'||resource?.type==='FUNCTION_GRAPH'||nonempty(resource?.content))
    &&(requirements.resource.role!=='TASK_DATA'||resource?.usage==='REQUIRED_INPUT'&&resource?.trigger==='INITIAL');
  const rows:AuthoringComponentRow[]=[];
  const add=(component:string,field:string,required:boolean,present:boolean,valid:boolean,visibility:'PUBLIC'|'PRIVATE',role:string,owner:'QUESTION_ITEM'|'ITEM_ASSESSMENT'='QUESTION_ITEM')=>{
    const state:AuthoringComponentState=!required?(component==='HINTS'&&present&&!valid?'BLOCKED':'NOT_REQUIRED')
      :stageOrder[stage]<stageOrder[owner]?'PLANNED':!present?'MISSING':valid?'GENERATED':'BLOCKED';
    rows.push({key:`${activity.activityId}:${component}`,activityId:activity.activityId,component,path:`${path}.${field}`,required,
      owner,dueStage:owner,validationStage:'WORKSHOP_REVIEW',visibility,role,state,
      ...(['MISSING','BLOCKED'].includes(state)?{code:`AUTHORING_COMPONENT_${component}_${state==='MISSING'?'MISSING':'INVALID'}`,
        action:state==='MISSING'?'GENERATE_MISSING' as const:'REPAIR_EXISTING' as const}:{})});
  };
  add('QUESTION','question',true,nonempty(item.question),nonempty(item.question),'PUBLIC','TASK');
  add('SCENARIO','scenario',requirements.scenario,nonempty(item.scenario),nonempty(item.scenario),'PUBLIC','TASK_DATA');
  add('REFERENCE','expectedSolution',true,nonempty(item.expectedSolution),nonempty(item.expectedSolution),'PRIVATE','ASSESSED_RESULT');
  add('EXPLANATION','explanation',true,nonempty(item.explanation),nonempty(item.explanation),'PRIVATE','EXPLANATION');
  // The renderer already displays the orientation in scenario; do not create a second hidden field.
  const guidance=hasWorkshopGuidance(item.scenario,params.language);
  add('GUIDANCE','scenario',requirements.initialGuidance,guidance,guidance,'PUBLIC','GENERAL_RULE');
  add('HINTS','hints',requirements.hintsCount>0,Array.isArray(item.hints)&&item.hints.length>0,
    Array.isArray(item.hints)&&item.hints.length===requirements.hintsCount&&item.hints.every(nonempty),'PUBLIC','SOCRATIC_GUIDANCE');
  add('RESOURCE','supportPlan',requirements.resource.required,!!resource&&resource.type!=='NONE',!!resourceValid,'PUBLIC',requirements.resource.role);
  const resourceRow=rows[rows.length-1];
  if(resourceRow.state==='BLOCKED'){
    const fieldPath=(parts:(string|number)[])=>`${path}.supportPlan`+parts.map(p=>typeof p==='number'?`[${p}]`:`.${p}`).join('');
    const errors=parsedResource.success?[]:parsedResource.error.issues.flatMap<{path:string;code:string;message:string}>(issue=>issue.code==='unrecognized_keys'
      ?issue.keys.map(key=>({path:fieldPath([...issue.path,key]),code:issue.code,message:`Campo no admitido: ${key}`}))
      :[{path:fieldPath(issue.path),code:issue.code,message:issue.message}]);
    // Zod defaults and aborted child validation must not hide missing authoring fields.
    if(!resource?.type)errors.push({path:fieldPath(['type']),code:'required',message:'Declara type explícitamente según el contrato.'});
    if(requirements.resource.role==='TASK_DATA'&&(resource?.type==='TABLE'||!resource?.type&&requirements.resource.type==='TABLE')&&resource?.values===undefined)
      errors.push({path:fieldPath(['values']),code:'required',message:'La tabla de datos requiere values con todas sus celdas.'});
    if(errors.length){resourceRow.failureKind='FORMAT';resourceRow.validationErrors=errors;}
  }
  add('ASSESSMENT','assessmentSpec.requirements',true,Array.isArray(item.assessmentSpec?.requirements)&&item.assessmentSpec.requirements.length>0,
    Array.isArray(item.assessmentSpec?.requirements)&&item.assessmentSpec.requirements.length>0,'PRIVATE','CRITERIA','ITEM_ASSESSMENT');
  return rows;
}

export const AUTHORING_COMPONENT_GUIDANCE='Declara componentRequirements por actividad: {version:1,scenario:boolean,initialGuidance:boolean,hintsCount:entero>=0,resource:{required:boolean,type:ANY|TEXT|FUNCTION_GRAPH|TABLE|SEQUENCE|RESPONSE_ORGANIZER|ANALOGOUS_EXAMPLE,role:TASK_DATA|GENERAL_RULE|ANALOGOUS_EXAMPLE}}. Consigna, referencia privada y evaluación son obligatorias. Usa el máximo de pistas configurado como límite; no impongas tres pistas si se configuró otra cantidad. No declares obligatorio un recurso opcional. Para leer o comparar gráficas de funciones usa resource={required:true,type:FUNCTION_GRAPH,role:TASK_DATA}. No entregues el dibujo que debe realizar el alumno. Elige solo representaciones existentes; no prometas gráficas que no pueden representarse. initialGuidance exige una Orientación previa visible en scenario. PLANNED es intención, no contenido ni aprobación.';
