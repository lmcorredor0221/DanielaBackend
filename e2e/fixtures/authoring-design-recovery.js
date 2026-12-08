import {readFileSync} from 'node:fs';
import {randomUUID} from 'node:crypto';
import {AuthoringDraftService} from '../../apps/api/dist/application/authoring/draft-service.js';
import {AuthoringContextService} from '../../apps/api/dist/application/authoring/context.service.js';
import {PgAuthoringOperationRepository} from '../../apps/api/dist/infrastructure/pg/authoring-operation.repo.js';
import {AiRuntime} from '../../apps/api/dist/services/ai-runtime.js';
import {authoringBudgetHash} from '../../apps/api/dist/application/authoring/execution-budget.js';
import {sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../../apps/api/dist/application/authoring/review-quality.service.js';
import {AUTHORING_REVIEW_CONTRACT_VERSION} from '@plataforma/contracts';
import {AUTHORING_OUTPUT_TOKENS} from '../../apps/api/dist/application/authoring/item-assessment.service.js';

// Recorded content is unchanged; only tenant curriculum IDs and test receipts are rebound.
// No test approval of the real workshop is represented by these fixtures.
export async function seedMissingRubricDesign(pool,{tenantId,teacherId,subjectId,competencyId}){
 const trace=JSON.parse(readFileSync(new URL('../../test/fixtures/authoring/design-recovery.json',import.meta.url))).operations[0];
 const actor={tenantId,userId:teacherId,role:'docente'};
 const focus={competencyIds:[competencyId],learningObjectiveIds:[],conceptIds:[],achievementCriterionIds:[]};
 const config={creationMode:'AI',competencyIds:[competencyId],knowledgeMode:'AI_ONLY',curriculumFocus:focus,knowledgeSourceIds:[]};
 const draft=await new AuthoringDraftService(pool).create(actor,{title:'Diseño recuperado — fixture P12',subjectId,config,publication:{}});
 const context=await new AuthoringContextService(pool).resolveAuthorizedContext(actor,subjectId,[],{includeCurriculum:true,includeSourceExcerpts:true,workshopDraftId:draft.id,offeringId:draft.offeringId||null,scopeResolution:draft.scopeResolution});
 const runtime=await AiRuntime.forTenant(tenantId,true);
 const instruction='Conserva las tres actividades del diseño y sus criterios; crea preguntas para revisión docente.';
 const options={scope:'PHASES',instruction,lockedFields:[],expectedRevision:draft.revision};
 const hashPayload={tenantId,draftId:draft.id,baseRevision:draft.revision,scope:'PHASES',lockedFields:[],instruction,targetPhaseIndex:null,itemAction:null,targetItemId:null,subjectId,sourceIds:[],sourcesSignature:[]};
 const requestHash=authoringBudgetHash(hashPayload),id='aop_'+randomUUID();
 const snapshot={actor,draft:{id:draft.id,version:draft.revision,title:draft.title,subject_id:subjectId,offering_id:draft.offeringId,scope_resolution:draft.scopeResolution,config:draft.config,publication:{}},context,hashPayload,options,
  effectiveProvider:runtime.config.activeProvider,effectiveModel:runtime.provider.defaultModel,runtimeConfigVersion:runtime.version,maxOutputTokens:Math.max(AUTHORING_OUTPUT_TOKENS,runtime.config.maxOutputTokens||0),acceptedAt:Date.now()};
 const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId,draftId:draft.id,operationId:id,baseRevision:draft.revision,requestHash,scope:'PHASES',targetPhaseIndex:null,
  provider:runtime.config.activeProvider,model:runtime.provider.defaultModel,runtimeConfigVersion:Number(runtime.version),reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION};
 const design=structuredClone(trace.designRecovery.value);
 for(const phase of design.phasePlan)for(const activity of phase.activities)activity.curriculum=structuredClone(focus);
 const budget=structuredClone(trace.budget);budget.bindingHash=authoringBudgetHash(binding);
 const estimatedTokens=Math.max(AUTHORING_OUTPUT_TOKENS,Number(runtime.config.maxOutputTokens)||0);
 budget.limits.tokens=budget.limits.calls*estimatedTokens*5;
 budget.limits.costUsd=budget.limits.calls*runtime.priceCatalog.costUsd(runtime.config.activeProvider,runtime.provider.defaultModel,{inputTokens:estimatedTokens*4,outputTokens:estimatedTokens});
 const checkpoints={designPolicyVersion:2,designRecoverySequence:1,designRecovery:sealReviewUnitCheckpoint({...binding,value:design,sourceHash:authoringBudgetHash(design),state:'REVIEWING'}),
  executionBudget:sealReviewUnitCheckpoint({...binding,budget})};
 for(const stage of trace.stages)checkpoints[stage.key]={stage:stage.stage,unit:stage.unit,promptHash:stage.promptHash,finishReason:'stop',output:{reply:JSON.stringify({design})},
  usage:stage.usage,provider:runtime.config.activeProvider,model:runtime.provider.defaultModel,source:'FIXTURE',receivedAt:stage.receivedAt};
 const op={id,tenantId,teacherId,draftId:draft.id,baseRevision:draft.revision,scope:'PHASES',lockedFields:[],requestHash,status:'FAILED',model:runtime.provider.defaultModel,
  promptTokens:Number(trace.usage.input),completionTokens:Number(trace.usage.output),cachedTokens:Number(trace.usage.cached),costUsd:Number(trace.usage.costUsd),durationMs:0,repaired:true,usageStatus:'KNOWN',usageSource:'FIXTURE',createdAt:Date.now(),updatedAt:Date.now()};
 await new PgAuthoringOperationRepository(pool).create(op);
 await pool.query('UPDATE authoring_operations SET stage=$3,progress=$4::jsonb,request_snapshot=$5::jsonb,checkpoints=$6::jsonb WHERE tenant_id=$1 AND id=$2',
  [tenantId,id,'PEDAGOGICAL_REPAIR',JSON.stringify(trace.error),JSON.stringify(snapshot),JSON.stringify(checkpoints)]);
 return {op,draft,design,budget};
}

export function recoveredDesignProvider({stage,defaultResponse,parsedUserPrompt}){
 if(stage==='DESIGN'||stage==='RUBRIC'||stage==='PEDAGOGICAL_REPAIR')return {fixtureHttpError:{status:500,message:'No regenerar diseño, rúbrica ni reparar fixture confirmado.'}};
 if(stage==='QUESTION_ITEM'){
  const item=structuredClone(defaultResponse.item),n=Number(item.activityId.split('_').at(-1));
  const question=[null,'Calcula la pendiente de la tangente a C(x)=x^2+4x+10 en x=2.',
   'Calcula C\'(x) para C(x)=x^2+4x+10, justifica las reglas aplicadas y verifica el resultado con un cociente de diferencias en x=2.',
   'Para I(x)=-x^2+10x en [0,10], calcula la derivada, determina dónde se maximiza el ingreso, verifica que sea máximo e interpreta el resultado.'][n];
  const solution=[null,'8','C\'(x)=2x+4. Se aplica potencia, suma y constante. En x=2 la derivada vale 8; el cociente central simétrico también vale 8.',
   'I\'(x)=-2x+10; se anula en x=5. I\'\'(x)=-2<0; por tanto el ingreso máximo se obtiene al producir 500 unidades.'][n];
  delete item.mathVerification;delete item.expectedAnswerRegexes;
  return {item:{...item,question,expectedSolution:solution,explanation:solution,
   initialGuidance:'La derivada de x^n es n*x^(n-1). En un ejemplo distinto, h(x)=3x^2 tiene derivada 6x.',
   scenario:'Empresa hipotética: C(x)=x^2+4x+10 e I(x)=-x^2+10x. x se expresa en cientos de unidades, las cantidades monetarias en miles de soles. Se estudia x=2 para el costo y [0,10] para el ingreso.',
   hints:['Identifica la función y el punto o intervalo solicitado.','Aplica la regla de la potencia a cada término.','Comprueba el resultado con la expresión original y explica su significado.']}};
 }
 if(stage==='ITEM_ASSESSMENT'){
  const a=parsedUserPrompt.item.activityPlan;
  return {...defaultResponse,requirements:a.evidenceUnits.map((ev,i)=>({id:'req_'+ev.id,criterionId:a.criterionIds[Math.min(i,a.criterionIds.length-1)],evidenceIds:[ev.id],label:ev.description,description:ev.description,
   kind:'CONTENT',demandRole:a.activityId==='act_2'&&i===1?'JUSTIFICATION':'PRODUCT',rules:[],behavior:{},supportHints:[]}))};
 }
}
