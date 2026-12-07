import type { AgentRequest, AgentResponse } from '@plataforma/contracts';
import type { AiGateway } from '@plataforma/ai-gateway';
import { AiRuntime, type TenantRuntimeContext } from '../services/ai-runtime.js';
import { getDbPool } from '../db/pool.js';
import { PgPlatformAiProbeRepository } from '../infrastructure/pg/platform-ai-probe.repo.js';
import { JobExecutionError } from './job-error.js';

export interface PlatformAiProbeJobData { tenantId:string; operationId:string; configVersion:number; eventId?:string }
type ProbeRuntime=Pick<TenantRuntimeContext,'tenantId'|'config'|'gateway'|'configRevision'>;
type ProbeRuntimeLoader=(tenantId:string)=>Promise<ProbeRuntime>;
type PlatformProbeHandler=(data:PlatformAiProbeJobData)=>Promise<Record<string,unknown>>;

function modelFor(runtime:ProbeRuntime):string{
  const provider=runtime.config.activeProvider;
  return provider==='deepseek'?runtime.config.deepseekModel:provider==='openai'?runtime.config.openaiModel:
    provider==='gemini'?runtime.config.geminiModel:'mock';
}
function hasCredential(runtime:ProbeRuntime):boolean{
  const provider=runtime.config.activeProvider;
  return Boolean(provider==='deepseek'?runtime.config.deepseekApiKey:provider==='openai'?runtime.config.openaiApiKey:
    provider==='gemini'?runtime.config.geminiApiKey:false);
}
function errorResult(error:any):{outcome:'FAILED'|'UNKNOWN';resultCode:string;message:string}{
  const code=String(error?.code||'AI_PROBE_FAILED').toUpperCase().slice(0,80);
  const attempts=Number(error?.providerAttemptCount||0);
  if(error?.code==='QUOTA_EXCEEDED')return{outcome:'FAILED',resultCode:'QUOTA_EXCEEDED',message:'La cuota disponible no permitió iniciar la prueba; no se llamó al proveedor.'};
  if(attempts>0&&error?.providerResponseReceived!==true){
    if(['AUTH','BAD_RESPONSE'].includes(code))return{outcome:'FAILED',resultCode:'PROVIDER_REJECTED',message:'El proveedor rechazó la solicitud o la credencial guardada.'};
    return{outcome:'UNKNOWN',resultCode:'PROVIDER_OUTCOME_UNKNOWN',message:'La llamada no confirmó una respuesta. El consumo se conserva como incierto y no se repetirá automáticamente.'};
  }
  if(attempts>0)return{outcome:'FAILED',resultCode:'PROVIDER_RESPONSE_INVALID',message:'El proveedor respondió, pero no se pudo confirmar la prueba.'};
  return{outcome:'FAILED',resultCode:code==='MISSING_AI_KEY'?'AI_PROVIDER_NOT_CONFIGURED':'AI_PROBE_NOT_STARTED',
    message:'No se inició una llamada al proveedor. Revisa la configuración guardada y vuelve a consultar.'};
}

/** One-attempt, durable probe using the tenant gateway and an idempotent operation receipt. */
export function createPlatformAiProbeJobHandler(options:{
  pool?:any;controlSchema?:string;loadRuntime?:ProbeRuntimeLoader;now?:()=>number;leaseMs?:number
}={}):PlatformProbeHandler{
  const pool=()=>options.pool||getDbPool();
  const controlSchema=options.controlSchema||process.env.PLATFORM_CONTROL_SCHEMA||'platform_control';
  let repository:PgPlatformAiProbeRepository|undefined;
  const repo=()=>repository||(repository=new PgPlatformAiProbeRepository(pool(),controlSchema));
  const loadRuntime=options.loadRuntime||((tenantId:string)=>AiRuntime.forTenant(tenantId));
  const now=options.now||(()=>Date.now());
  const leaseMs=Math.max(60_000,Math.min(150_000,options.leaseMs||90_000));
  return async(data)=>{
    if(!data?.tenantId||!data.operationId||!Number.isInteger(data.configVersion)||data.configVersion<1)
      throw new JobExecutionError('INVALID_PLATFORM_AI_PROBE_JOB',false);
    const claim=await repo().claim(data.tenantId,data.operationId,data.configVersion,now(),leaseMs);
    if(claim.status==='IN_PROGRESS')throw new JobExecutionError('PLATFORM_AI_PROBE_IN_PROGRESS',true);
    if(claim.status==='NOT_FOUND'||claim.status==='INVALID_EVENT')throw new JobExecutionError('PLATFORM_AI_PROBE_INVALID_OPERATION',false);
    if(claim.status==='TENANT_INACTIVE')throw new JobExecutionError('PLATFORM_AI_PROBE_TENANT_INACTIVE',true);
    if(claim.status==='TERMINAL')return{success:claim.receipt?.status==='COMPLETED',status:claim.receipt?.status||'FAILED',operationId:data.operationId,replayed:true};
    if(claim.status!=='CLAIMED')throw new JobExecutionError('PLATFORM_AI_PROBE_CLAIM_FAILED',true);

    let runtime:ProbeRuntime;
    try{runtime=await loadRuntime(data.tenantId);}
    catch(error){
      await repo().complete(data.tenantId,data.operationId,'FAILED',{resultCode:'AI_RUNTIME_UNAVAILABLE',message:'No fue posible cargar el runtime del tenant; no se inició la prueba.'},now());
      return{success:false,status:'FAILED',operationId:data.operationId};
    }
    const provider=runtime.config.activeProvider;
    const model=modelFor(runtime);
    if(runtime.tenantId!==data.tenantId||runtime.configRevision!==data.configVersion||provider!==claim.provider||model!==claim.model||
      !runtime.config.configured||!hasCredential(runtime)||provider==='mock'){
      await repo().complete(data.tenantId,data.operationId,'FAILED',{resultCode:'AI_CONFIG_STALE',message:'La configuración o credencial cambió antes de la llamada; no se consultó al proveedor.'},now());
      return{success:false,status:'FAILED',operationId:data.operationId};
    }

    const requestId=data.operationId;
    const request:AgentRequest<{prompt:string;systemPrompt:string}>={
      requestId,correlationId:data.operationId,tenantId:data.tenantId,agentType:'PlatformAdminAgent',taskType:'platform_ai_connection_probe',
      usageContext:{workflowId:data.operationId,workflowType:'PLATFORM_AI_CONNECTION_PROBE',stage:'CONNECTIVITY_PROBE'},
      policyVersion:'platform-ai-probe-v1',contextReferences:[],input:{
        systemPrompt:'Esta es una prueba de conectividad administrativa. No recibes ni debes inferir datos del tenant. Responde brevemente y no incluyas secretos.',
        prompt:'Responde únicamente con una confirmación breve de que recibiste esta prueba.'
      },constraints:{language:'es',maxOutputTokens:24,temperature:0,promptCacheEligible:false,maxAttempts:1,timeoutMs:45_000,
        reasoningEffort:'none',requireLiveProvider:process.env.NODE_ENV!=='test'}
    };
    try{
      const response=await runtime.gateway.dispatch<{prompt:string;systemPrompt:string},Record<string,unknown>>(request) as AgentResponse<Record<string,unknown>>;
      const reply=String((response.output as any)?.reply||'').trim();
      if(response.status!=='COMPLETED'||!reply)throw Object.assign(new Error('PROVIDER_RESPONSE_EMPTY'),{code:'PROVIDER_RESPONSE_EMPTY',providerAttemptCount:1,providerResponseReceived:true});
      const simulated=response.modelMetadata.usageSource==='FIXTURE';
      const result={resultCode:'PROVIDER_RESPONDED',message:simulated?'El adaptador de prueba respondió; no se contactó un proveedor externo.':'El proveedor guardado respondió correctamente.',
        consumption:{inputTokens:response.usage.inputTokens,outputTokens:response.usage.outputTokens,costUsd:response.usage.estimatedCostUsd},simulated};
      const receipt=await repo().complete(data.tenantId,data.operationId,'COMPLETED',result,now());
      return{success:receipt.status==='COMPLETED',status:receipt.status,operationId:data.operationId,simulated};
    }catch(error:any){
      const mapped=errorResult(error);
      const consumption=error?.providerResponseReceived===true&&error?.usage?{
        inputTokens:Number(error.usage.inputTokens||0),outputTokens:Number(error.usage.outputTokens||0),costUsd:Number(error.usage.estimatedCostUsd||0)
      }:undefined;
      const result={resultCode:mapped.resultCode,message:mapped.message,...(consumption?{consumption}:{})};
      const receipt=await repo().complete(data.tenantId,data.operationId,mapped.outcome,result,now());
      return{success:false,status:receipt.status,operationId:data.operationId};
    }
  };
}
