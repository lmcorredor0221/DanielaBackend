import test from 'node:test';
import assert from 'node:assert/strict';
import type { AssessmentPolicy, ItemAssessmentSpecV4 } from '@plataforma/contracts';
import { scoreQuestionComponents } from '../src/assessment/question-component-scoring.ts';
import { scoreWorkshop } from '../src/assessment/question-scoring.ts';

const policy:AssessmentPolicy={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,7000,5000,2500],helpPenaltyBasis:'HIGHEST_LEVEL',
  scaleMax:5,decimals:2,rounding:'HALF_UP',allowAutomaticEvaluation:false,allowAutomaticPublication:false,minConfidence:80,
  delegation:{helpFactors:true,minFactorBps:1,maxFactorBps:10000,minConfidence:true}};
const spec:ItemAssessmentSpecV4={version:4,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[1,2,3,4].map(i=>({
  id:`r${i}`,criterionId:'c',label:`Requisito ${i}`,description:`Condición de aceptación ${i}`,kind:'CONTENT',rules:[],behavior:{},supportHints:[]})),
  rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[1,2,3,4].map(i=>({id:`c${i}`,label:`Componente ${i}`,criterionId:'c',weightBps:2500,
    requirementIds:[`r${i}`],levels:[{id:'none',achievementBps:0,label:'Sin evidencia',descriptor:'No hay evidencia suficiente para acreditar el componente.'},
      {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Resuelve una parte relevante del componente, pero deja otro aspecto pendiente.'},
      {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Resuelve y sustenta con evidencia todo el componente.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}))}};
const verification=(levels:Array<[string,string]>,turn:number)=>({diagnosis:{componentLevels:levels.map(([componentId,levelId])=>({componentId,levelId,achievementBps:levelId==='full'?10000:levelId==='partial'?5000:0}))},
  details:{extraction:{components:levels.map(([id,levelId])=>({id,levelId,evidence:levelId==='none'?[]:[{turn}]}))}}});
const event=(cycleIndex:number,levels:Array<[string,string]>,turn:number)=>({cycleIndex,verification:verification(levels,turn)});
const levels=(c1:string,c2:string,c3:string,c4:string):Array<[string,string]>=>[['c1',c1],['c2',c2],['c3',c3],['c4',c4]];

test('equal component weights give 75% for three of four and preserve the denominator',()=>{
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[event(0,levels('full','full','full','none'),1)],helps:[],provisional:false});
  assert.equal(score.exactScore,'7.5');
  const workshop=scoreWorkshop({policy,items:[{itemId:'q',maxPoints:10}],results:[{itemId:'q',status:'CLOSED_ASSESSED',cycleIndex:0,highestDeliveredLevel:0,assessedPoints:score.exactScore,componentScoringVersion:1}]});
  assert.equal(workshop.publishedGradeExact,'3.75');
});

test('weighted components use configured weights, not the count of correct parts',()=>{
  const weighted={...spec,componentScoring:{version:1 as const,components:spec.componentScoring.components.map((c,i)=>({...c,weightBps:[4000,3000,2000,1000][i]}))}};
  const score=scoreQuestionComponents({spec:weighted,maxPoints:10,policy,responses:[event(0,levels('full','full','full','none'),1)],helps:[]});
  assert.equal(score.exactScore,'9');
});

test('a directed hint discounts only the targeted component',()=>{
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[event(1,levels('full','full','full','full'),1)],
    helps:[{cycleIndex:1,helpLevel:1,componentIds:['c4']}],provisional:false});
  assert.equal(score.exactScore,'9.25');
  assert.equal(score.components.find(c=>c.componentId==='c1')?.helpFactorBps,10000);
  assert.equal(score.components.find(c=>c.componentId==='c4')?.helpFactorBps,7000);
});

test('confirmed autonomous credit before help is retained inside that same component',()=>{
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[
    event(0,levels('full','full','full','partial'),1),event(1,levels('full','full','full','full'),2)],
    helps:[{cycleIndex:1,helpLevel:1,componentIds:['c4']}],provisional:false});
  assert.equal(score.exactScore,'9.625');
  assert.deepEqual(score.components[3].ledger,[
    {fromBps:0,toBps:5000,factorBps:10000,sourceTurn:1,helpCycleIndexes:[]},
    {fromBps:5000,toBps:10000,factorBps:7000,sourceTurn:2,helpCycleIndexes:[1]}
  ]);
});

test('cumulative citations attribute only newly achieved credit to the later helped turn',()=>{
  const first=event(0,levels('full','full','full','partial'),1);
  const second=event(1,levels('full','full','full','full'),2);
  (second.verification.details.extraction.components[3] as any).evidence=[{turn:1},{turn:2}];
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[first,second],
    helps:[{cycleIndex:1,helpLevel:1,componentIds:['c4']}],provisional:false});
  assert.equal(score.exactScore,'9.625');
  assert.deepEqual(score.components[3].ledger,[
    {fromBps:0,toBps:5000,factorBps:10000,sourceTurn:1,helpCycleIndexes:[]},
    {fromBps:5000,toBps:10000,factorBps:7000,sourceTurn:2,helpCycleIndexes:[1]}
  ]);
});

test('a later contradiction removes the most recent unsupported tranche and keeps earlier proof',()=>{
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[
    event(0,levels('full','full','full','partial'),1),event(1,levels('full','full','full','full'),2),event(1,levels('full','full','full','partial'),3)],
    helps:[{cycleIndex:1,helpLevel:1,componentIds:['c4']}],provisional:false});
  assert.equal(score.exactScore,'8.75');
  assert.equal(score.components[3].achievementBps,5000);
});

test('neutral or unrelated help does not reduce points; explicit no-discount is respected',()=>{
  const noDiscount={...spec,componentScoring:{version:1 as const,components:spec.componentScoring.components.map(c=>c.id==='c4'?{...c,helpPenalty:'NO_DISCOUNT' as const}:c)}};
  const score=scoreQuestionComponents({spec:noDiscount,maxPoints:10,policy,responses:[event(1,levels('full','full','full','full'),1)],
    helps:[{cycleIndex:1,helpLevel:3,componentIds:['c4']}],provisional:false});
  assert.equal(score.exactScore,'10');
});

test('teacher component adjustment is audited and uses only the targeted component help factor',()=>{
  const score=scoreQuestionComponents({spec,maxPoints:10,policy,responses:[event(1,levels('full','full','full','partial'),1)],
    helps:[{cycleIndex:1,helpLevel:1,componentIds:['c4']}],
    teacherAdjustments:[{componentId:'c4',achievementBps:10000,cycleIndex:1,sourceTurn:1}],provisional:false});
  assert.equal(score.exactScore,'9.25');
  assert.equal(score.components[0].earnedPoints,'2.5');
  assert.equal(score.components[3].earnedPoints,'1.75');
});

test('deterministic mathematics vetoes LLM credit for RESULT while preserving PROCESS credit',()=>{
  const mapped={...spec,componentScoring:{version:1 as const,components:spec.componentScoring.components.map((c,i)=>({...c,mathRole:i===0?'RESULT' as const:'PROCESS' as const}))}};
  const response={...verification(levels('full','full','full','full'),1),mathVerification:{status:'INCONSISTENT'}};
  const score=scoreQuestionComponents({spec:mapped,maxPoints:10,policy,responses:[{cycleIndex:0,verification:response}],helps:[],provisional:false});
  assert.equal(score.exactScore,'7.5');
  assert.equal(score.components[0].achievementBps,0);
  assert.equal(score.components[0].status,'NOT_DEMONSTRATED');
  assert.equal(score.components[1].achievementBps,10000);
});

test('only VERIFIED mathematics can receive evaluator-selected RESULT credit; teacher adjustments remain explicit',()=>{
  const mapped={...spec,componentScoring:{version:1 as const,components:spec.componentScoring.components.map((c,i)=>({...c,mathRole:i===0?'RESULT' as const:'PROCESS' as const}))}};
  const full=verification(levels('full','full','full','full'),1);
  const accepted=scoreQuestionComponents({spec:mapped,maxPoints:10,policy,responses:[{cycleIndex:0,verification:{...full,mathVerification:{status:'VERIFIED'}}}],helps:[],provisional:false});
  assert.equal(accepted.exactScore,'10');
  const reviewed=scoreQuestionComponents({spec:mapped,maxPoints:10,policy,responses:[{cycleIndex:0,verification:{...full,mathVerification:{status:'UNVERIFIABLE'}}}],helps:[],provisional:false});
  assert.equal(reviewed.exactScore,'7.5');
  const teacherCorrected=scoreQuestionComponents({spec:mapped,maxPoints:10,policy,responses:[{cycleIndex:0,verification:{...full,mathVerification:{status:'INCONSISTENT'}}}],
    helps:[],teacherAdjustments:[{componentId:'c1',achievementBps:10000,cycleIndex:0,sourceTurn:1}],provisional:false});
  assert.equal(teacherCorrected.exactScore,'10');
  assert.equal(teacherCorrected.components[0].achievementBps,10000);
});
