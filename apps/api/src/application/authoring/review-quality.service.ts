import {ensureIncrementalPedagogicalQuality,incrementalManifestMatches,partialManifestMatches,pedagogicalReviewContext} from './incremental-quality.service.js';
import crypto from 'node:crypto';
import { EvaluatorNormalizer } from '@plataforma/agents';
import { pedagogicalContentHash, PEDAGOGICAL_CONTENT_HASH_VERSION, authoringIntegrityFindings } from '@plataforma/domain';
import { AiRuntime } from '../../services/ai-runtime.js';
import { config as apiConfig } from '../../config.js';
import { workshopDemandIssues } from './pedagogical-quality.service.js';
import { AUTHORING_OUTPUT_TOKENS,AUTHORING_PROVIDER_TIMEOUT_MS } from './item-assessment.service.js';
import { resolveWorkshopLanguage, workshopLanguageInstruction } from '@plataforma/contracts';

function stable(value:any):any{return Array.isArray(value)?value.map(stable):value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().filter(k=>value[k]!==undefined).map(k=>[k,stable(value[k])])):value}
function receiptPayload(tenantId:string,draftId:string,review:any,receipt:any):string{
  return JSON.stringify(stable({purpose:'pedagogical-review-v1',tenantId,draftId,contentHash:review.contentHash,
    reviewVersion:review.version,hashAlgorithmVersion:review.hashAlgorithmVersion,status:review.status,issues:review.issues||[],manifest:review.manifest,
    reviewedBy:review.reviewedBy,reviewedAt:review.reviewedAt,reviewMethod:review.reviewMethod,
    source:receipt.source,issuedAt:receipt.issuedAt}));
}
const reviewUnitCheckpointPayload=(checkpoint:any)=>{
  const {serverReceipt,...payload}=checkpoint||{};
  return JSON.stringify(stable(payload));
};
export const AUTHORING_REVIEW_UNIT_PIPELINE_VERSION='p10-04a-1';
export function reviewUnitCheckpointKey(itemId:string):string{
  return `reviewUnit_${crypto.createHash('sha256').update(String(itemId)).digest('hex').slice(0,40)}`;
}
/** Sign operation-local review evidence so checkpoint JSON cannot impersonate an evaluated unit. */
export function sealReviewUnitCheckpoint(checkpoint:any):any{
  const next=structuredClone(checkpoint);delete next.serverReceipt;
  next.serverReceipt={version:1,signature:crypto.createHmac('sha256',apiConfig.JWT_SECRET).update(reviewUnitCheckpointPayload(next)).digest('hex')};
  return next;
}
export function hasTrustedReviewUnitCheckpoint(checkpoint:any,expected:any={}):boolean{
  if(!checkpoint||checkpoint.pipelineVersion!==AUTHORING_REVIEW_UNIT_PIPELINE_VERSION||checkpoint.serverReceipt?.version!==1)return false;
  if(Object.entries(expected).some(([key,value])=>canonicalComparable(checkpoint[key])!==canonicalComparable(value)))return false;
  const expectedSignature=crypto.createHmac('sha256',apiConfig.JWT_SECRET).update(reviewUnitCheckpointPayload(checkpoint)).digest();
  let actual:Buffer;try{actual=Buffer.from(String(checkpoint.serverReceipt.signature||''),'hex')}catch{return false}
  return actual.length===expectedSignature.length&&crypto.timingSafeEqual(actual,expectedSignature);
}
function canonicalComparable(value:any):string{return JSON.stringify(stable(value))??'';}
export function pedagogicalReviewRequired(config:any):boolean{
  return Boolean(config?.pedagogicalReview)||(config?.phases||[]).some((phase:any)=>Array.isArray(phase.items)&&phase.items.length>0);
}
export function sealPedagogicalReview(config:any,tenantId:string,draftId:string,source:string):any{
  const next=structuredClone(config),review=next.pedagogicalReview;
  if(!review||!['PASS','NEEDS_REVIEW','PARTIAL'].includes(review.status)||review.contentHash!==pedagogicalContentHash(next))return next;
  if(review.status==='PARTIAL'?(review.version!==3||!partialManifestMatches(next,review.manifest))
    :review.version>=3&&!incrementalManifestMatches(next,review.manifest))return next;
  review.hashAlgorithmVersion=PEDAGOGICAL_CONTENT_HASH_VERSION;
  delete review.serverReceipt;
  const receipt:any={version:1,source,issuedAt:Date.now()};
  receipt.signature=crypto.createHmac('sha256',apiConfig.JWT_SECRET).update(receiptPayload(tenantId,draftId,review,receipt)).digest('hex');
  review.serverReceipt=receipt;
  return next;
}
export function hasTrustedPedagogicalReview(config:any,tenantId:string,draftId:string):boolean{
  if(!pedagogicalReviewRequired(config))return true;
  const review=config?.pedagogicalReview,receipt=review?.serverReceipt;
  if(!review||!receipt||receipt.version!==1||!['PASS','NEEDS_REVIEW'].includes(review.status))return false;
  if(review.version>=3&&!incrementalManifestMatches(config,review.manifest))return false;
  const currentHash=pedagogicalContentHash(config);
  if(review.contentHash!==currentHash||review.hashAlgorithmVersion!==PEDAGOGICAL_CONTENT_HASH_VERSION)return false;
  return authenticReviewReceipt(config,tenantId,draftId);
}
export function trustedPedagogicalReviewUnits(config:any,tenantId:string,draftId:string):any[]|undefined{
  return authenticReviewReceipt(config,tenantId,draftId)&&Array.isArray(config?.pedagogicalReview?.manifest?.units)
    ?config.pedagogicalReview.manifest.units:undefined;
}
export function hasTrustedPartialPedagogicalReview(config:any,tenantId:string,draftId:string):boolean{
  return config?.pedagogicalReview?.status==='PARTIAL'&&partialManifestMatches(config,config.pedagogicalReview.manifest)
    &&authenticReviewReceipt(config,tenantId,draftId);
}
function authenticReviewReceipt(config:any,tenantId:string,draftId:string):boolean{
  const review=config?.pedagogicalReview,receipt=review?.serverReceipt;
  if(!review||!receipt||receipt.version!==1||review.hashAlgorithmVersion!==PEDAGOGICAL_CONTENT_HASH_VERSION)return false;
  const expected=crypto.createHmac('sha256',apiConfig.JWT_SECRET).update(receiptPayload(tenantId,draftId,review,receipt)).digest();
  let actual:Buffer;try{actual=Buffer.from(String(receipt.signature||''),'hex')}catch{return false}
  return actual.length===expected.length&&crypto.timingSafeEqual(actual,expected);
}
export function generatedReviewMatchesSnapshot(config:any,candidateReview:any,draftRevision:number,appliedRevision:number):boolean{
  if(!pedagogicalReviewRequired(config)||!candidateReview||!config?.pedagogicalReview)return false;
  if(candidateReview.status==='PARTIAL'||config.pedagogicalReview.status==='PARTIAL')return false;
  if(!Number.isInteger(draftRevision)||!Number.isInteger(appliedRevision)||appliedRevision<0||appliedRevision>draftRevision)return false;
  const currentHash=pedagogicalContentHash(config),stored=config.pedagogicalReview;
  return candidateReview.contentHash===currentHash&&stored.contentHash===currentHash
    &&candidateReview.status===stored.status&&JSON.stringify(stable(candidateReview.issues||[]))===JSON.stringify(stable(stored.issues||[]));
}

/** Record an explicit teacher decision against the exact server-side content. */
export function teacherPedagogicalReview(actor:{tenantId:string;userId:string},draftId:string,config:any):any{
  const incomplete=authoringIntegrityFindings(config);
  if(incomplete.length)throw Object.assign(new Error(incomplete.map(f=>f.message).join(' ')),{status:422,code:'AUTHORING_CONTENT_INCOMPLETE',issues:incomplete});
  const structural=workshopDemandIssues(config);
  if(structural.length)throw Object.assign(new Error(structural.join(' ')),{status:422,code:'AUTHORING_DEMAND_INVALID'});
  return sealPedagogicalReview({...config,pedagogicalReview:{version:2,status:'PASS',issues:[],contentHash:pedagogicalContentHash(config),
    reviewedBy:actor.userId,reviewedAt:Date.now(),reviewMethod:'TEACHER'}},actor.tenantId,draftId,`TEACHER_REVIEW:${actor.userId}`);
}

/** Review an edited design without rewriting any teacher content. Called outside DB locks. */
export async function refreshPedagogicalReview(actor:{tenantId:string;userId:string},draft:any,execute?:(request:any)=>Promise<any>,authorizedContext?:any){
  const config=draft.config;
  const workshopLanguage=resolveWorkshopLanguage(config?.language??config?.lang);
  const incomplete=authoringIntegrityFindings(config);
  if(incomplete.length)throw Object.assign(new Error(incomplete.map(f=>f.message).join(' ')),{status:422,code:'AUTHORING_CONTENT_INCOMPLETE',issues:incomplete});
  if(!pedagogicalReviewRequired(config))return config;
  if(hasTrustedPedagogicalReview(config,actor.tenantId,draft.id)&&!config.pedagogicalReview.issues?.some((issue:any)=>issue.severity==='BLOCKER'))return config;
  const structural=workshopDemandIssues(config);
  if(structural.length)throw Object.assign(new Error(structural.join(' ')),{status:422,code:'AUTHORING_DEMAND_INVALID'});
  const runtime=execute?undefined:await AiRuntime.forTenant(actor.tenantId);
  const dispatch=execute||((request:any)=>runtime!.gateway.execute(request));
  const provider=runtime?.config.activeProvider;
  const runtimeBinding=runtime?{provider,model:provider==='openai'?runtime.config.openaiModel:provider==='deepseek'?runtime.config.deepseekModel:runtime.config.geminiModel,
    maxOutputTokens:runtime.config.maxOutputTokens,temperature:0,reasoningEffort:'none'}:{provider:'CONTROLLED_TEST_EXECUTOR'};
  const trustedUnits=authenticReviewReceipt(config,actor.tenantId,draft.id)?config.pedagogicalReview.manifest?.units:undefined;
  // One explicit review invocation gets one reservation ID. Provider-level retries
  // inside AiGateway retain this ID, while a teacher-triggered retry after failure
  // must be able to reserve fresh quota and reach the provider again.
  const reviewRunId=crypto.randomUUID();
  let issues:any[]=[],manifest:any,reviewedValue=config;
  try{
    const quality=await ensureIncrementalPedagogicalQuality({mode:'WORKSHOP',value:config,scope:'REVIEW',maxRepairs:0,
      trustedUnits,context:pedagogicalReviewContext(config,authorizedContext,runtimeBinding),validate:workshopDemandIssues,
      run:async(stage,unit,prompt,key)=>{
        const response=await dispatch({requestId:`design_review_${draft.id}_${reviewRunId}_${unit}`,correlationId:`design_review_${draft.id}_${draft.revision}`,
          tenantId:actor.tenantId,userId:actor.userId,agentType:'AuthoringAgent',taskType:'pedagogical_design_review',policyVersion:'pedagogical-demand-v3-incremental',
          usageContext:{workflowId:draft.id,workflowType:'AUTHORING_REVIEW',stage},contextReferences:[],
          constraints:{language:'es',maxOutputTokens:AUTHORING_OUTPUT_TOKENS,timeoutMs:AUTHORING_PROVIDER_TIMEOUT_MS,temperature:0,
            reasoningEffort:'none',requireLiveProvider:true},
          input:{systemPrompt:`${prompt.systemPrompt}\n\nRevisa también la coherencia del idioma de salida del taller. ${workshopLanguageInstruction(workshopLanguage)} Comprueba el idioma de cada campo textual dirigido a estudiantes; cita la ruta exacta si detectas una mezcla no justificada. No traduzcas ni reescribas contenido durante la revisión. Las citas, nombres propios, unidades, fórmulas y fuentes originales se conservan. Devuelve los hallazgos de revisión en español para la interfaz docente.`,prompt:prompt.userPrompt}});
        if(response.status!=='COMPLETED')throw new Error('No se completó la revisión pedagógica.');
        const reply=response.output?.reply;
        const parsed=typeof reply==='string'?JSON.parse(EvaluatorNormalizer.extractFirstBalancedJson(reply)||reply):reply;
        return parsed?.[key]??parsed;
      }});
    issues=quality.issues;manifest=quality.manifest;reviewedValue=quality.value;
  }catch(error:any){
    const preserved:any={status:error.status||422,code:error.code||'PEDAGOGICAL_REVIEW_UNAVAILABLE',issues:error.issues};
    for(const key of ['partialOutput','finishReason','provider','model','usage','requestId','stage','retryable','reviewConflict','repairDecisions','reviewTarget'])
      if(error[key]!==undefined)preserved[key]=error[key];
    throw Object.assign(new Error(error.message||'No se pudo revisar el diseño; se conservó tu contenido.'),preserved);
  }
  return sealPedagogicalReview({...reviewedValue,pedagogicalReview:{version:3,manifest,status:issues.length?'NEEDS_REVIEW':'PASS',issues,contentHash:pedagogicalContentHash(reviewedValue)}},actor.tenantId,draft.id,'EXPLICIT_REVIEW');
}
