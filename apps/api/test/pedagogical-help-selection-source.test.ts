import test from 'node:test';
import assert from 'node:assert/strict';
import {generateQuestionHelp} from '../src/application/question-pedagogy.ts';
import {initialHelpCycleState} from '@plataforma/domain';

const hint=(id:string,status:'DRAFT'|'REVIEWED',text:string,level=1)=>({id,level,strategy:'GUIDED_QUESTION' as const,status,text});
const item=(supportHints:any[])=>({id:'q1',question:'Identifica un síntoma observable del caso.',scenario:'El usuario esperó cuarenta minutos.',assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'NONE',
  requirements:[{id:'r1',criterionId:'c1',label:'Síntoma',description:'Nombra el síntoma observable.',kind:'CONTENT',demandRole:'PRODUCT',rules:[],behavior:{},supportHints:[]}],
  rules:[],behavior:{},supportHints},curriculum:{criterionIds:['c1']}});
const input=(supportHints:any[])=>({tenantId:'t',userId:'u',sessionId:'s',subjectId:'sub',workshopId:'w',versionNumber:1,title:'Taller',config:{evalMode:'Automática',hintGenerationMode:'TEACHER',responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'}},
  item:item(supportHints),studentMessage:'Necesito una pista',attempts:1,hintsUsed:0,previousResponses:[],deliveredHelps:[],deliveredHintIds:[],state:initialHelpCycleState(),verification:{status:'PARTIAL',diagnosis:{requirements:[{id:'r1',label:'Síntoma',status:'MISSING',gap:'IDEA'}]}}});

test('a V3 draft hint cannot be delivered in teacher mode or consume a provider turn',async()=>{
 let calls=0;const runtime:any={respond:async()=>{calls++;return {reply:'unexpected'};}};
 await assert.rejects(generateQuestionHelp(runtime,input([hint('draft_1','DRAFT','¿Qué hecho concreto aparece en el relato?')]) as any),
   (error:any)=>error.code==='AUTHORED_HINT_UNAVAILABLE');
 assert.equal(calls,0);
});

test('teacher mode delivers only the reviewed hint and preserves its exact authored wording',async()=>{
 let calls=0;const runtime:any={respond:async()=>{calls++;return {reply:'unexpected'};}};
 const authored='¿Qué hecho concreto del relato permite reconocer el síntoma?';
 const result=await generateQuestionHelp(runtime,input([
   hint('draft_1','DRAFT','La respuesta es que esperó cuarenta minutos.'),
   hint('reviewed_1','REVIEWED',authored,2)
 ]) as any);
 assert.equal(calls,0);assert.equal(result.generatedBy,'teacher');assert.equal(result.providerCallMade,false);
 assert.ok(result.reply.includes(authored));assert.doesNotMatch(result.reply,/cuarenta minutos/);
 assert.equal(result.hintSelection.hintId,'reviewed_1');
});
