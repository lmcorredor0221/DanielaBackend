import crypto from 'node:crypto';
import {canonicalAuthoringJson} from '@plataforma/domain';

export const authoringBudgetHash=(value:any)=>crypto.createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify(value)))).digest('hex');
/** Admission is distinct from the durable operation ledger and the gateway quota.
 * A configured alias is only recognised on Daniela's direct adapter (ai.service).
 * A change of alias or stale capability sheet falls back to the local ceiling. */
export const AUTHORING_STAGE_INPUT_LIMIT=100_000;
const directFlash={context:1_000_000,output:384_000,
  verified:'2026-12-15',expires:'2027-03-15',source:'https://api-docs.deepseek.com/quick_start/pricing/'};

export function authoringAdmission(provider:string,model:string,output:number,inputEstimate:number,now=Date.now()){
  if(!Number.isSafeInteger(output)||output<1||!Number.isSafeInteger(inputEstimate)||inputEstimate<0)
    throw Object.assign(new Error('La estimación de autoría debe ser finita y positiva.'),{code:'AUTHORING_ACTION_BUDGET_INVALID'});
  const known=provider==='deepseek'&&model==='deepseek-flash'&&now<Date.parse(directFlash.expires);
  const margin=Math.max(2048,Math.ceil(inputEstimate*.10));
  const ceiling=known?Math.max(0,directFlash.context-output-margin):AUTHORING_STAGE_INPUT_LIMIT;
  return {inputLimit:Math.min(AUTHORING_STAGE_INPUT_LIMIT,ceiling),margin,
    providerContextLimitKnown:known,providerContextLimit:known?directFlash.context:undefined,
    outputAllowed:!known||output<=directFlash.output,verified:known?directFlash.verified:undefined};
}

export const AUTHORING_PROMPT_ESTIMATE_METHOD='UTF16_CODE_UNITS_DIV_2_V1';
export function estimateAuthoringPrompt(input:{stage:string;unit:string;unitGroup?:string;systemPrompt:string;userPrompt:string;outputTokenLimit:number;inputTokenLimit:number;inputLimitBasis?:string;inputLimitMultiplier?:number;providerContextLimitKnown?:boolean}){
  const systemPrompt=String(input.systemPrompt||''),userPrompt=String(input.userPrompt||'');
  const promptCharacters=systemPrompt.length+userPrompt.length;
  const estimatedInputTokens=Math.ceil(promptCharacters/2);
  let userPromptFields:Array<{name:string;characters:number;estimatedInputTokens:number}>=[];
  let userPromptSections:Array<{name:string;characters:number;estimatedInputTokens:number}>=[];
  try{
    const parsed=JSON.parse(userPrompt),measure=(name:string,value:any)=>{
      const characters=(typeof value==='string'?value:JSON.stringify(value)).length;
      return {name:name.slice(0,100),characters,estimatedInputTokens:Math.ceil(characters/2)};
    };
    if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)){
      userPromptFields=Object.entries(parsed).map(([name,value])=>measure(name,value)).sort((a,b)=>b.characters-a.characters).slice(0,24);
      userPromptSections=Object.entries(parsed).map(([name,value])=>measure(name,value)).sort((a,b)=>b.characters-a.characters).slice(0,24);
      const rules=parsed.citationRules;
      if(rules&&typeof rules==='object'&&!Array.isArray(rules)){
        for(const name of ['validSources','rejectedReview','preparationEvidence','instruction','policy','schema'])
          if(Object.prototype.hasOwnProperty.call(rules,name))userPromptSections.push(measure(`citationRules.${name}`,rules[name]));
      }
      userPromptSections=userPromptSections.sort((a,b)=>b.characters-a.characters).slice(0,32);
    }
  }catch{}
  const unitGroup=typeof input.unitGroup==='string'&&/^[A-Z0-9_:-]{1,80}$/.test(input.unitGroup)?input.unitGroup:undefined;
  const inputLimitBasis=input.inputLimitBasis==='LOCAL_OUTPUT_MULTIPLIER'?'LOCAL_OUTPUT_MULTIPLIER':'LOCAL_CONFIGURED_LIMIT';
  return {version:1,stage:String(input.stage).slice(0,48),unit:String(input.unit).slice(0,160),...(unitGroup?{unitGroup}:{}),method:AUTHORING_PROMPT_ESTIMATE_METHOD,
    promptHash:crypto.createHash('sha256').update(systemPrompt).update('\0').update(userPrompt).digest('hex'),
    systemCharacters:systemPrompt.length,userCharacters:userPrompt.length,promptCharacters,estimatedInputTokens,
    outputTokenLimit:Math.max(0,Math.floor(Number(input.outputTokenLimit)||0)),
    estimatedRequestTokens:estimatedInputTokens+Math.max(0,Math.floor(Number(input.outputTokenLimit)||0)),
    inputTokenLimit:Math.max(0,Math.floor(Number(input.inputTokenLimit)||0)),inputLimitBasis,
    ...(inputLimitBasis==='LOCAL_OUTPUT_MULTIPLIER'?{inputLimitMultiplier:Math.max(0,Number(input.inputLimitMultiplier)||0)}:{}),
    providerContextLimitKnown:Boolean(input.providerContextLimitKnown),
    exceedsInputLimit:estimatedInputTokens>Math.max(0,Math.floor(Number(input.inputTokenLimit)||0)),
    userPromptFields,userPromptSections,omittedUserPromptFieldCount:Math.max(0,(userPrompt.startsWith('{')?(()=>{try{return Object.keys(JSON.parse(userPrompt)||{}).length}catch{return 0}})():0)-userPromptFields.length)};
}
type Limits={calls:number;tokens:number;costUsd:number;repairsPerUnit:number;repairsGlobal:number;formatPerUnit:number;reportsPerUnit:number;assessmentPerUnit:number};
type Entry={key:string;group:string;kind:'INITIAL'|'REPAIR'|'ASSESSMENT'|'FORMAT'|'REPORT';tokens:number;costUsd:number;state:'RESERVED'|'SETTLED';usage?:any};
export interface AuthoringBudgetState {version:1;bindingHash:string;limits:Limits;entries:Entry[]}
const error=(code:string,message:string)=>Object.assign(new Error(message),{code});

/** Separate local bounds plus an operation ceiling; AiGateway remains the quota/pricing authority. */
export class AuthoringExecutionBudget {
  private state:AuthoringBudgetState;
  constructor(binding:any,limits:Limits,saved:AuthoringBudgetState|undefined,private persist:(state:AuthoringBudgetState)=>Promise<void>){
    if(Object.values(limits).some(value=>!Number.isFinite(value)||value<0))
      throw error('AUTHORING_ACTION_BUDGET_INVALID','Los límites de ejecución deben ser finitos y no negativos.');
    const bindingHash=authoringBudgetHash(binding);
    if(saved&&(saved.version!==1||saved.bindingHash!==bindingHash||authoringBudgetHash(saved.limits)!==authoringBudgetHash(limits)
      ||!Array.isArray(saved.entries)||new Set(saved.entries.map(row=>row.key)).size!==saved.entries.length
      ||saved.entries.some(row=>!['RESERVED','SETTLED'].includes(row.state)||!Number.isFinite(row.tokens)||row.tokens<0||!Number.isFinite(row.costUsd)||row.costUsd<0)))
      throw error('AUTHORING_ACTION_BUDGET_CHECKPOINT_INVALID','El presupuesto guardado no corresponde a la operación; no se reinician sus reservas.');
    this.state=saved?structuredClone(saved):{version:1,bindingHash,limits,entries:[]};
  }
  snapshot(){return structuredClone(this.state)}
  async reserve(key:string,group:string,kind:Entry['kind'],tokens:number,costUsd:number){
    if(this.state.entries.some(row=>row.key===key))throw error('AUTHORING_DISPATCH_UNCERTAIN','Existe una reserva de esta llamada sin respuesta reutilizable. No se repetirá su consumo automáticamente.');
    const {entries,limits}=this.state;
    if(!Number.isFinite(tokens)||tokens<0||!Number.isFinite(costUsd)||costUsd<0)throw error('AUTHORING_ACTION_BUDGET_INVALID','Estimación de consumo inválida.');
    const count=(k:Entry['kind'],g?:string)=>entries.filter(row=>row.kind===k&&(!g||row.group===g)).length;
    const repairs=(g?:string)=>count('REPAIR',g)+count('ASSESSMENT',g);
    if(['REPAIR','ASSESSMENT'].includes(kind)&&(repairs(group)>=limits.repairsPerUnit||repairs()>=limits.repairsGlobal)
      ||kind==='ASSESSMENT'&&count(kind,group)>=limits.assessmentPerUnit
      ||kind==='FORMAT'&&count(kind,group)>=limits.formatPerUnit||kind==='REPORT'&&count(kind,group)>=limits.reportsPerUnit)
      throw error('AUTHORING_ACTION_BUDGET_EXHAUSTED',`Se agotó el presupuesto ${kind} de ${group}; se conserva el progreso validado.`);
    const usedTokens=entries.reduce((n,row)=>n+(row.usage?Number(row.usage.inputTokens||0)+Number(row.usage.outputTokens||0):row.tokens),0);
    const usedCost=entries.reduce((n,row)=>n+(row.usage?Number(row.usage.estimatedCostUsd||0):row.costUsd),0);
    if(entries.length>=limits.calls||usedTokens+tokens>limits.tokens||usedCost+costUsd>limits.costUsd+0.000001)
      throw error('AUTHORING_OPERATION_BUDGET_EXHAUSTED','Se agotó el techo de llamadas, tokens o costo de la operación.');
    const next=structuredClone(this.state);next.entries.push({key,group,kind,tokens,costUsd,state:'RESERVED'});
    await this.persist(next);this.state=next; // Lost claim cannot authorize dispatch.
  }
  async settle(key:string,usage:any){
    const current=this.state.entries.find(row=>row.key===key);
    if(!current||current.state==='SETTLED')return;
    for(const field of ['inputTokens','outputTokens','estimatedCostUsd'])if(!Number.isFinite(Number(usage?.[field]))||Number(usage[field])<0)
      throw error('AUTHORING_ACTION_USAGE_INVALID','La respuesta no contiene consumo reconciliable; se conserva la reserva.');
    const next=structuredClone(this.state),row=next.entries.find(row=>row.key===key)!;
    row.state='SETTLED';row.usage={inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,cachedTokens:usage.cachedTokens||0,estimatedCostUsd:usage.estimatedCostUsd};
    await this.persist(next);this.state=next;
  }
}
