import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreQuestion, scoreWorkshop } from '../src/assessment/question-scoring.ts';
import { AssessmentPolicySchema, resolveAssessmentPolicy } from '@plataforma/contracts';
import { aggregateSectionWorkshopGrade } from '../src/assessment/subject-grade.ts';

const base = {
  schemaVersion: 1, kind: 'QUESTION_HELP_V1', helpFactorsBps: [10000,8000,7000,5000],
  helpPenaltyBasis: 'DELIVERED_COUNT', scaleMax: 5, decimals: 2, rounding: 'HALF_UP',
  allowAutomaticEvaluation: true, allowAutomaticPublication: false, minConfidence: 80,
  delegation: {helpFactors:true,minFactorBps:1,maxFactorBps:9999,minConfidence:false,helpPenaltyBasis:true}
};
const outcome = (itemId:string, cycleIndex:any=0, highestDeliveredLevel:any=cycleIndex) =>
  ({itemId,status:'CORRECT' as const,cycleIndex,highestDeliveredLevel});

test('Excel: ten questions total 100; question 8 contributes twice as much and two helps deduct 30% once',()=>{
  const policy=AssessmentPolicySchema.parse(base);
  const items=[10,10,10,10,10,10,10,20,5,5].map((maxPoints,i)=>({itemId:String(i+1),maxPoints}));
  const result=scoreWorkshop({policy,items,results:items.map(x=>outcome(x.itemId,x.itemId==='8'?2:0))});
  assert.equal(result.items[7].points,14);
  assert.equal(result.exactSubtotalPoints,'94');
  assert.equal(result.publishedGradeExact,'4.70');
  assert.equal(scoreQuestion({...outcome('q',1,3),maxPoints:20},policy).points,16);
  assert.equal(scoreQuestion({...outcome('q',3,1),maxPoints:20},policy).points,10);
});
test('old snapshots retain highest-level semantics; per-workshop override is authorized and immutable',()=>{
  const {helpPenaltyBasis,...old}=base;
  const policy=AssessmentPolicySchema.parse({...old,delegation:{helpFactors:true,minFactorBps:1,maxFactorBps:9999,minConfidence:false}});
  assert.equal(scoreQuestion({...outcome('q',1,3),maxPoints:20},policy).points,10);
  const snapshot={id:'p',revision:1,policy};
  assert.throws(()=>resolveAssessmentPolicy(snapshot,{helpPenaltyBasis:'DELIVERED_COUNT'} as any));
  const configured=AssessmentPolicySchema.parse(base);
  const effective=resolveAssessmentPolicy({id:'p',revision:2,policy:configured},{helpFactorsBps:[10000,9000,6000,2500]});
  assert.equal(scoreQuestion({...outcome('q',3),maxPoints:20},effective.policy).points,5);
  assert.deepEqual(configured.helpFactorsBps,[10000,8000,7000,5000]);
});

const scheme={schemaVersion:1 as const,cuts:[{id:'c1',name:'Corte 1',weightBps:4000,workshopShareBps:5000},{id:'c2',name:'Corte 2',weightBps:6000,workshopShareBps:6000}],assignmentCuts:{a:'c1',b:'c1',c:'c1',d:'c2'}};
const grades=[{assignmentId:'a',weight:35,isGraded:true,publishedScore:5},{assignmentId:'b',weight:35,isGraded:true,publishedScore:4},{assignmentId:'c',weight:30,isGraded:true,publishedScore:3},{assignmentId:'d',weight:100,isGraded:true,publishedScore:5}];
test('Excel cuts: 40% × 50% × 35%; preserve missing non-workshop components',()=>{
  const result=aggregateSectionWorkshopGrade(grades,{decimals:4,scheme});
  assert.equal(result.status,'PARTIAL_COMPONENTS');
  assert.equal(result.score,null);
  assert.equal((result as any).exactWorkshopContribution,'2.6100');
  assert.equal((result as any).maximumWorkshopContribution,2.8);
  assert.equal((result as any).remainingComponentPercent,44);
  const onlyA=grades.map(x=>({...x,publishedScore:x.assignmentId==='a'?5:0}));
  assert.equal((aggregateSectionWorkshopGrade(onlyA,{decimals:4,scheme}) as any).workshopContribution,0.35);
});
test('per-cut percentages are independent; complete components publish and pending scores do not become zero',()=>{
  const full={...scheme,cuts:scheme.cuts.map(x=>({...x,workshopShareBps:10000}))};
  assert.equal(aggregateSectionWorkshopGrade(grades,{decimals:2,scheme:full}).exactScore,'4.62');
  assert.equal(aggregateSectionWorkshopGrade(grades.map(x=>({...x,publishedScore:null})),{decimals:2,scheme}).status,'PENDING_GRADES');
  assert.equal(aggregateSectionWorkshopGrade(grades.map(x=>({...x,weight:1})),{decimals:2,scheme}).status,'INVALID_WEIGHTS');
  assert.equal(aggregateSectionWorkshopGrade([...grades,{assignmentId:'new',weight:1,isGraded:true,publishedScore:5}],{decimals:2,scheme}).status,'PENDING_CONFIGURATION');
  assert.throws(()=>aggregateSectionWorkshopGrade(grades,{decimals:2,scheme:{...scheme,cuts:[scheme.cuts[0]]}}));
});

test('empty and future cuts remain pending without a zero or renormalized grade',()=>{
  const empty=aggregateSectionWorkshopGrade([],{decimals:2,scheme:{...scheme,assignmentCuts:{}}});
  assert.equal(empty.status,'PENDING_CONFIGURATION');
  assert.equal(empty.score,null);
  assert.deepEqual((empty as any).pendingCutIds,['c1','c2']);
  const future=aggregateSectionWorkshopGrade([{assignmentId:'a',weight:100,isGraded:true,publishedScore:5}],{decimals:2,scheme:{...scheme,assignmentCuts:{a:'c1'}}});
  assert.equal(future.status,'PENDING_CONFIGURATION');
  assert.equal(future.score,null);
  assert.deepEqual((future as any).pendingCutIds,['c2']);
});
