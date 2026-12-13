import type { AssessmentPolicy, ItemAssessmentSpecV4 } from '@plataforma/contracts';
import { ItemAssessmentSpecV4Schema } from '@plataforma/contracts';
import { ValidationError } from '../errors.js';

const SCALE=10n**16n;
const BPS=10000n;
type PointAmount=number|string;
export interface ComponentResponseEvent { cycleIndex:number; verification:any }
export interface ComponentHelpEvent { cycleIndex:number; helpLevel:number; componentIds?:string[] }
export interface ComponentTeacherAdjustment { componentId:string; achievementBps:number; cycleIndex:number; sourceTurn:number }
export interface ComponentCreditTranche { fromBps:number; toBps:number; factorBps:number; sourceTurn:number; helpCycleIndexes:number[] }
export interface ComponentScoringProjection {
  provisional:boolean; score:string|null;
  components:Array<{componentId:string;label:string;criterionId:string;competencyIds:string[];learningObjectiveIds:string[];conceptIds:string[];curriculumCriterionIds:string[];weightBps:number;achievementBps:number;earnedPoints:string;maxPoints:string;
    helpFactorBps:number;status:'FULL'|'PARTIAL'|'NOT_DEMONSTRATED';ledger:ComponentCreditTranche[]}>;
}
export interface ComponentScoringResult extends ComponentScoringProjection { exactScore:string|null }

function maxUnits(value:PointAmount):bigint {
  if(typeof value==='number'&&!Number.isFinite(value))throw new ValidationError('Máximo no finito.');
  const match=/^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(String(value));
  if(!match)throw new ValidationError('El máximo requiere hasta cuatro decimales exactos.');
  const units=BigInt(match[1])*10000n+BigInt((match[2]||'').padEnd(4,'0'));
  if(units<=0n)throw new ValidationError('El máximo debe ser positivo.');
  return units;
}
function exact(value:bigint):string {
  const s=value.toString().padStart(17,'0'),integer=s.slice(0,-16),fraction=s.slice(-16).replace(/0+$/,'');
  return fraction?`${integer}.${fraction}`:integer;
}
function json(value:any):any { return typeof value==='string'?JSON.parse(value):value; }
function responseVerification(value:any):any { return json(value?.verification??value)||{}; }
function evidenceTurns(verification:any,componentId:string):number[] {
  const rows=verification?.details?.extraction?.components;
  const row=Array.isArray(rows)?rows.find((entry:any)=>entry.id===componentId):undefined;
  return Array.isArray(row?.evidence)?row.evidence.map((entry:any)=>Number(entry.turn)).filter((turn:number)=>Number.isInteger(turn)&&turn>0):[];
}

/** Deterministic V2 component projection. The LLM selects only configured levels and evidence; this module owns all arithmetic. */
export function scoreQuestionComponents(input:{spec:ItemAssessmentSpecV4|unknown;maxPoints:PointAmount;policy:AssessmentPolicy;
  responses:ComponentResponseEvent[];helps:ComponentHelpEvent[];teacherAdjustments?:ComponentTeacherAdjustment[];provisional?:boolean}):ComponentScoringResult {
  const spec=ItemAssessmentSpecV4Schema.parse(input.spec),maximum=maxUnits(input.maxPoints);
  const policy=input.policy;
  const tranches=new Map<string,ComponentCreditTranche[]>();
  const currentLevels=new Map<string,number>();
  const components=spec.componentScoring.components;
  for(const component of components)tranches.set(component.id,[]);

  for(let responseIndex=0;responseIndex<input.responses.length;responseIndex++){
    const event=input.responses[responseIndex],verification=responseVerification(event);
    const diagnosis=verification?.diagnosis;
    const selected=Array.isArray(diagnosis?.componentLevels)?diagnosis.componentLevels:[];
    for(const component of components){
      const chosen=selected.find((entry:any)=>entry.componentId===component.id);
      const level=component.levels.find(entry=>entry.id===chosen?.levelId);
      if(!level||Number(chosen?.achievementBps)!==level.achievementBps)continue; // uncertain or older assessment: keep prior confirmed credit
      const list=tranches.get(component.id)!;
      const earned=list.reduce((sum,row)=>sum+row.toBps-row.fromBps,0);
      // The math engine, never the semantic evaluator, controls result credit.
      // Explicit teacher adjustments below remain the audited override path.
      const mathStatus=verification?.mathVerification?.status;
      const desired=component.mathRole==='RESULT'&&mathStatus&&mathStatus!=='VERIFIED'?0:level.achievementBps;
      if(desired<earned){
        let remove=earned-desired;
        while(remove>0&&list.length){const last=list[list.length-1],size=last.toBps-last.fromBps;
          if(size<=remove){remove-=size;list.pop();}else{last.toBps-=remove;remove=0;}}
      }else if(desired>earned){
        const turns=evidenceTurns(verification,component.id);
        // Evidence may be cumulative: its earliest quote can support credit
        // already earned in a prior response. Attribute a newly earned tranche
        // to the latest supporting turn so old evidence does not erase a later
        // hint penalty.
        const sourceTurn=turns.length?Math.max(...turns):responseIndex+1;
        const sourceCycle=Number(input.responses[sourceTurn-1]?.cycleIndex??event.cycleIndex);
        const targets=input.helps.filter(help=>help.cycleIndex<=sourceCycle&&help.componentIds?.includes(component.id));
        const effective=component.helpPenalty==='NO_DISCOUNT'?[]:targets;
        const highest=Math.max(0,...effective.map(help=>help.helpLevel));
        const count=effective.length;
        const factorIndex=effective.length?(policy.helpPenaltyBasis==='DELIVERED_COUNT'?Math.min(3,count):Math.min(3,highest)):0;
        const factorBps=policy.helpFactorsBps[factorIndex];
        list.push({fromBps:earned,toBps:desired,factorBps,sourceTurn,helpCycleIndexes:effective.map(help=>help.cycleIndex)});
      }
      currentLevels.set(component.id,desired);
    }
  }

  for(const adjustment of input.teacherAdjustments||[]){
    const component=components.find(entry=>entry.id===adjustment.componentId);
    const level=component?.levels.find(entry=>entry.achievementBps===adjustment.achievementBps);
    if(!component||!level||!Number.isInteger(adjustment.cycleIndex)||adjustment.cycleIndex<0||adjustment.cycleIndex>3
      ||!Number.isInteger(adjustment.sourceTurn)||adjustment.sourceTurn<1)
      throw new ValidationError('El ajuste docente debe corresponder a un componente, nivel y evidencia existentes.');
    const list=tranches.get(component.id)!;
    const earned=list.reduce((sum,row)=>sum+row.toBps-row.fromBps,0);
    if(level.achievementBps<earned){
      let remove=earned-level.achievementBps;
      while(remove>0&&list.length){const last=list[list.length-1],size=last.toBps-last.fromBps;
        if(size<=remove){remove-=size;list.pop();}else{last.toBps-=remove;remove=0;}}
    }else if(level.achievementBps>earned){
      const effective=component.helpPenalty==='NO_DISCOUNT'?[]:input.helps.filter(help=>help.cycleIndex<=adjustment.cycleIndex&&help.componentIds?.includes(component.id));
      const highest=Math.max(0,...effective.map(help=>help.helpLevel)),count=effective.length;
      const factorIndex=effective.length?(policy.helpPenaltyBasis==='DELIVERED_COUNT'?Math.min(3,count):Math.min(3,highest)):0;
      list.push({fromBps:earned,toBps:level.achievementBps,factorBps:policy.helpFactorsBps[factorIndex],sourceTurn:adjustment.sourceTurn,
        helpCycleIndexes:effective.map(help=>help.cycleIndex)});
    }
  }

  let total=0n;
  const breakdown=components.map(component=>{
    const list=tranches.get(component.id)!;
    const achievement=list.reduce((sum,row)=>sum+row.toBps-row.fromBps,0);
    const max=maximum*BigInt(component.weightBps)*100000000n;
    const earned=list.reduce((sum,row)=>sum+maximum*BigInt(component.weightBps)*BigInt(row.toBps-row.fromBps)*BigInt(row.factorBps),0n);
    total+=earned;
    const highestFactor=list.length?Math.min(...list.map(row=>row.factorBps)):10000;
    return {componentId:component.id,label:component.label,criterionId:component.criterionId,competencyIds:component.competencyIds,
      learningObjectiveIds:component.learningObjectiveIds,conceptIds:component.conceptIds,curriculumCriterionIds:component.curriculumCriterionIds,
      weightBps:component.weightBps,achievementBps:achievement,
      earnedPoints:exact(earned),maxPoints:exact(max),helpFactorBps:highestFactor,
      status:achievement===10000?'FULL' as const:achievement>0?'PARTIAL' as const:'NOT_DEMONSTRATED' as const,ledger:list.map(row=>({...row}))};
  });
  const score=exact(total);
  return {provisional:Boolean(input.provisional),score,exactScore:score,components:breakdown};
}

/** Read-only numerical helper used by review and release checks; never returns descriptors/private rubric prose. */
export function componentScoreMatches(actual:unknown,expected:ComponentScoringProjection):boolean {
  const value=json(actual);return Boolean(value&&value.score===expected.score&&value.provisional===expected.provisional&&Array.isArray(value.components)
    &&value.components.length===expected.components.length&&value.components.every((component:any,index:number)=>{
      const target=expected.components[index];
      return component.componentId===target.componentId&&component.label===target.label&&component.criterionId===target.criterionId
        &&canonical(component.competencyIds||[])===canonical(target.competencyIds)&&canonical(component.learningObjectiveIds||[])===canonical(target.learningObjectiveIds)
        &&canonical(component.conceptIds||[])===canonical(target.conceptIds)&&canonical(component.curriculumCriterionIds||[])===canonical(target.curriculumCriterionIds)&&component.weightBps===target.weightBps
        &&component.earnedPoints===target.earnedPoints&&component.maxPoints===target.maxPoints&&component.achievementBps===target.achievementBps
        &&component.helpFactorBps===target.helpFactorBps&&component.status===target.status
        &&canonical(component.ledger)===canonical(target.ledger);
    }));
}

function canonical(value:any):string {
  if(Array.isArray(value))return `[${value.map(canonical).join(',')}]`;
  if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
