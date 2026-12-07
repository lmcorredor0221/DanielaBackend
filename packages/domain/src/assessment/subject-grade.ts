import { ValidationError } from '../errors.js';
import { SectionGradingSchemeSchema, type SectionGradingScheme } from '@plataforma/contracts';

export interface SubjectGradeItem {
  assignmentId:string;
  /** Percentage, represented exactly with up to four decimal places. */
  weight:number|string;
  isGraded:boolean;
  /** Only an official published score belongs here; an AI proposal does not. */
  publishedScore:number|string|null;
}
export interface SubjectGradeResult {
  status:'READY'|'PENDING_GRADES'|'INVALID_WEIGHTS'|'NO_GRADED_ITEMS';
  score:number|null;
  /** Exact decimal representation of the final policy-rounded projection. */
  exactScore:string|null;
  /** Null only when a configured weight cannot be interpreted exactly. */
  weightTotal:string|null;
  missingAssignmentIds:string[];
}

const SCALE=10000n;
const FULL_WEIGHT=100n*SCALE;

function units(value:number|string):bigint|null {
  if(typeof value!=='string'&&typeof value!=='number') return null;
  if(typeof value==='number'&&!Number.isFinite(value)) return null;
  const text=String(value);
  if(text.length>24) return null;
  const match=/^(0|[1-9]\d*)(?:\.(\d{1,4}))?$/.exec(text);
  if(!match) return null;
  return BigInt(match[1])*SCALE+BigInt((match[2]||'').padEnd(4,'0'));
}

function decimal(value:bigint,places:number,fixed=false):string {
  if(!places) return value.toString();
  const digits=value.toString().padStart(places+1,'0');
  const fraction=fixed?digits.slice(-places):digits.slice(-places).replace(/0+$/,'');
  return fraction?`${digits.slice(0,-places)}.${fraction}`:digits.slice(0,-places);
}

/** Canonical course aggregation: no partial average, renormalization or intermediate rounding. */
export function aggregateSubjectGrade(items:readonly SubjectGradeItem[],options:{decimals:number}):SubjectGradeResult {
  if(!options||!Number.isInteger(options.decimals)||options.decimals<0||options.decimals>4) {
    throw new ValidationError('La precisión de la nota de asignatura debe ser explícita, entre cero y cuatro decimales.');
  }
  const ids=new Set<string>();
  for(const item of items) {
    if(typeof item.assignmentId!=='string'||!item.assignmentId.trim()||ids.has(item.assignmentId)) {
      throw new ValidationError('Las asignaciones deben tener identificadores únicos y no vacíos.');
    }
    if(typeof item.isGraded!=='boolean') throw new ValidationError('La condición calificable debe ser explícita.');
    ids.add(item.assignmentId);
  }
  const graded=items.filter(item=>item.isGraded);
  if(!graded.length) return {status:'NO_GRADED_ITEMS',score:null,exactScore:null,weightTotal:'0',missingAssignmentIds:[]};

  const missingAssignmentIds:string[]=[];
  const normalized=graded.map(item=>{
    const weight=units(item.weight);
    const score=item.publishedScore==null?null:units(item.publishedScore);
    if(item.publishedScore!=null&&(score===null||score>5n*SCALE)) {
      throw new ValidationError(`La nota publicada de ${item.assignmentId} debe estar entre 0 y 5, con hasta cuatro decimales.`);
    }
    if(item.publishedScore==null) missingAssignmentIds.push(item.assignmentId);
    return {weight,score};
  });
  const total=normalized.some(item=>item.weight===null)?null:normalized.reduce((sum,item)=>sum+item.weight!,0n);
  const weightTotal=total===null?null:decimal(total,4);
  if(total!==FULL_WEIGHT||normalized.some(item=>item.weight===null||item.weight<=0n||item.weight>FULL_WEIGHT)) {
    return {status:'INVALID_WEIGHTS',score:null,exactScore:null,weightTotal,missingAssignmentIds};
  }
  if(missingAssignmentIds.length) return {status:'PENDING_GRADES',score:null,exactScore:null,weightTotal,missingAssignmentIds};

  const numerator=normalized.reduce((sum,item)=>sum+item.weight!*item.score!,0n)*10n**BigInt(options.decimals);
  const denominator=FULL_WEIGHT*SCALE;
  const rounded=numerator/denominator+((numerator%denominator)*2n>=denominator?1n:0n);
  const exactScore=decimal(rounded,options.decimals,true);
  return {status:'READY',score:Number(exactScore),exactScore,weightTotal,missingAssignmentIds:[]};
}

export interface WorkshopWeightConfiguration {
  status:'READY'|'NO_GRADED_ITEMS'|'PENDING_CONFIGURATION'|'INVALID_WEIGHTS';
  pendingCutIds:string[];
  invalidCutIds:string[];
  unassignedAssignmentIds:string[];
  weightTotal:string|null;
}

/** Validate configuration without fabricating scores; future empty cuts are legal. */
export function validateSectionWorkshopWeights(items:readonly Omit<SubjectGradeItem,'publishedScore'>[],inputScheme?:SectionGradingScheme|null):WorkshopWeightConfiguration {
  const scheme=inputScheme?SectionGradingSchemeSchema.parse(inputScheme):null;
  const ids=new Set<string>();
  for(const item of items) {
    if(typeof item.assignmentId!=='string'||!item.assignmentId.trim()||ids.has(item.assignmentId)||typeof item.isGraded!=='boolean')
      throw new ValidationError('Las asignaciones requieren IDs únicos y condición calificable explícita.');
    ids.add(item.assignmentId);
  }
  const graded=items.filter(item=>item.isGraded),pendingCutIds:string[]=[],invalidCutIds:string[]=[],unassignedAssignmentIds:string[]=[];
  let invalid=items.some(item=>{const weight=units(item.weight);return weight===null||weight>FULL_WEIGHT||(item.isGraded?weight<=0n:weight!==0n);});
  if(!scheme) {
    const values=graded.map(item=>units(item.weight));
    const total=values.some(v=>v===null)?null:values.reduce<bigint>((sum,value)=>sum+value!,0n);
    return {status:invalid?'INVALID_WEIGHTS':!graded.length?'NO_GRADED_ITEMS':total===FULL_WEIGHT?'READY':'INVALID_WEIGHTS',
      pendingCutIds,invalidCutIds,unassignedAssignmentIds,weightTotal:total===null?null:decimal(total,4)};
  }
  for(const item of graded) if(!scheme.assignmentCuts[item.assignmentId])unassignedAssignmentIds.push(item.assignmentId);
  for(const cut of scheme.cuts) {
    const selected=graded.filter(item=>scheme.assignmentCuts[item.assignmentId]===cut.id);
    if(!cut.workshopShareBps) { if(selected.length){invalid=true;invalidCutIds.push(cut.id);} continue; }
    if(!selected.length) {pendingCutIds.push(cut.id);continue;}
    const weights=selected.map(item=>units(item.weight));
    if(weights.some(v=>v===null||v<=0n||v>FULL_WEIGHT)||weights.reduce<bigint>((sum,v)=>sum+(v??0n),0n)!==FULL_WEIGHT){invalid=true;invalidCutIds.push(cut.id);}
  }
  const coverage=scheme.cuts.reduce((sum,cut)=>sum+BigInt(cut.weightBps)*BigInt(cut.workshopShareBps),0n);
  return {status:invalid?'INVALID_WEIGHTS':pendingCutIds.length||unassignedAssignmentIds.length?'PENDING_CONFIGURATION':'READY',
    pendingCutIds,invalidCutIds,unassignedAssignmentIds,weightTotal:decimal(coverage,6)};
}

/** A component contribution is never renormalized into a complete course grade. */
export function aggregateSectionWorkshopGrade(items:readonly SubjectGradeItem[],options:{decimals:number;scheme?:SectionGradingScheme|null}) {
  if(!options.scheme) return aggregateSubjectGrade(items,options);
  aggregateSubjectGrade([],options); // Validate precision even if every workshop share is zero.
  const scheme=SectionGradingSchemeSchema.parse(options.scheme);
  const missingAssignmentIds=items.filter(item=>item.isGraded&&item.publishedScore==null).map(item=>item.assignmentId);
  const configuration=validateSectionWorkshopWeights(items,scheme);
  if(configuration.status!=='READY') return {...configuration,score:null,exactScore:null,missingAssignmentIds};
  let numerator=0n,coverage=0n;
  for(const cut of scheme.cuts) {
    const selected=items.filter(item=>item.isGraded&&scheme.assignmentCuts[item.assignmentId]===cut.id);
    if(cut.workshopShareBps===0) continue;
    aggregateSubjectGrade(selected,options); // Validate official score values; use unrounded values below.
    coverage+=BigInt(cut.weightBps)*BigInt(cut.workshopShareBps);
    for(const item of selected) {
      if(item.publishedScore!=null) numerator+=units(item.publishedScore)!*units(item.weight)!*BigInt(cut.weightBps)*BigInt(cut.workshopShareBps);
    }
  }
  const round=(n:bigint,d:bigint)=>{
    const scaled=n*10n**BigInt(options.decimals);
    return decimal(scaled/d+((scaled%d)*2n>=d?1n:0n),options.decimals,true);
  };
  const denominator=SCALE*FULL_WEIGHT*10000n*10000n;
  const complete=missingAssignmentIds.length===0;
  const contribution=complete?round(numerator,denominator):null;
  const full=coverage===10000n*10000n;
  return {status:!complete?'PENDING_GRADES':full?'READY':'PARTIAL_COMPONENTS',
    score:complete&&full?Number(contribution):null,exactScore:complete&&full?contribution:null,
    weightTotal:decimal(coverage,6),missingAssignmentIds,
    workshopContribution:contribution===null?null:Number(contribution),exactWorkshopContribution:contribution,
    maximumWorkshopContribution:Number(round(5n*coverage,10000n*10000n)),
    remainingComponentPercent:Number(decimal(10000n*10000n-coverage,6))};
}
