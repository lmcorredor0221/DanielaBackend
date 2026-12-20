import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateAuthoringPrompt} from '../src/application/authoring/execution-budget.ts';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.ts';

const incident={stage:'COHERENCE_REVIEW',unit:'case',systemPrompt:'s'.repeat(5098),outputTokenLimit:10000,inputTokenLimit:100000};
test('R8 V01 · presión exacta de la operación y techo inclusivo',()=>{
 for(const [n,expected] of [[194900,99999],[194902,100000],[194904,100001],[212359,108729]]){
  const m=estimateAuthoringPrompt({...incident,userPrompt:'x'.repeat(n)});
  assert.equal(m.estimatedInputTokens,expected);assert.equal(m.exceedsInputLimit,expected>100000);
 }
});
test('R8 V05 · mantener las 455 fuentes, sus identidades y privacidad con menos del 60 % de entrada',async()=>{
 const v={phases:[{items:Array.from({length:4},(_,i)=>({id:'item'+i,question:'¿Cómo justificas esta conclusión?',expectedSolution:'clave privada '+i,
    hints:Array.from({length:110},(_,j)=>'Una observación del grupo para considerar '+j)}))}],title:'Programa',language:'es',objective:'Contrastar'};
 for(const [language,note] of [['es','¿Qué indica «α»?'],['en','What does "α" mean?'],['fr','Que signifie « α » ?'],['pt','O que significa "α"?']]){
 v.language=language;
 v.phases[0].items[0].question=note+'\n\\';
 const messages:any[]=[];
 for(const relation of [false,true]){
  await ensurePedagogicalQuality({mode:'WORKSHOP',value:v,project:x=>x,context:{},scope:'FULL',maxRepairs:0,
    ...(relation?{reviewUnit:{kind:'RELATIONS' as const,id:'workshop'}}:{}),
    run:async(_,__,p)=>{messages.push(p);return {status:'PASS',issues:[]}}});
 }
 const [old,next]=messages.map(p=>JSON.parse(p.userPrompt).citationRules);
 assert.equal(old.validSources.length,455);
 assert.equal(next.validSources.length,455);
 const measured=messages.map(x=>x.systemPrompt.length+x.userPrompt.length);
 assert.ok(measured[1]<measured[0]*.6,JSON.stringify(measured));
 assert.deepEqual(next.validSources,old.validSources.map((x:any)=>[x.sourceId,x.text,x.visibility,x.field,x.repairable]));
 assert.equal(new Set(next.validSources.map((x:any)=>x[0])).size,455);
 assert.equal(next.validSources.filter((x:any)=>x[2]==='PRIVATE_REFERENCE').length,4);
 }
});

import {authoringAdmission,authoringBudgetHash} from '../src/application/authoring/execution-budget.ts';
import {relationBlocks,reviewParts,runRelationReview} from '../src/application/authoring/relation-review.ts';
import {projectAuthoringOperation} from '../src/application/authoring/operation-diagnostics.ts';
import {sealReviewUnitCheckpoint,reviewUnitCheckpointKey,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.ts';
import {AUTHORING_REVIEW_CONTRACT_VERSION} from '@plataforma/contracts';

test('R8 V04 · límites independientes, vigencia y configuración desconocida',()=>{
 const policy=(model:string,out:number,date='2026-12-15')=>authoringAdmission('deepseek',model,out,108729,Date.parse(date));
 assert.equal(policy('deepseek-flash',10000).providerContextLimit,1_000_000);
 assert.equal(policy('deepseek-flash',10000).inputLimit,policy('deepseek-flash',50000).inputLimit);
 assert.equal(policy('deepseek-flash',384001).outputAllowed,false);
 assert.equal(policy('deepseek-flash',512,'2028-01-01').providerContextLimitKnown,false);
 assert.equal(policy('alias',10000).providerContextLimitKnown,false);
 assert.equal(authoringAdmission('mock','deepseek-flash',10000,10000).providerContextLimitKnown,false);
 assert.throws(()=>policy('deepseek-flash',NaN));
});
test('R8 V06 · auditar cada pareja una o más veces sin depender de enlaces declarados',()=>{
 for(const n of [1,4,5,40]){
  const pairs=new Set<string>();
  for(const block of relationBlocks(n,Math.max(1,Math.ceil(n/4))))
   for(const x of block)for(const y of block)if(x<y)pairs.add(x+'-'+y);
  assert.equal(pairs.size,n*(n-1)/2);
  if(n===40)assert.ok(pairs.has('0-39'));
 }
});
test('R8 V06 · no se pierde la observación entre P1 y P40. Un bloque fallido nunca produce PASS',async()=>{
 const items=Array.from({length:40},(_,i)=>({id:'p'+i,question:'¿Qué justificarías?'}));
 const sources=items.map((_,i)=>({sourceId:'s'+i,text:'evidencia'.repeat(80),visibility:'STUDENT_VISIBLE',field:'question',repairable:true,
   canonicalPath:'phases[0].items['+i+'].question',aliases:[]}));
 const prompt={systemPrompt:'revisor',userPrompt:JSON.stringify({content:{phases:[{items}]},citationRules:{instruction:''}})};
 const limit=9000,parts=reviewParts(prompt,sources,limit);
 assert.ok(parts.length>1);
 assert.ok(parts.every(x=>x.prompt.userPrompt.length+x.prompt.systemPrompt.length<=limit*2));
 const calls=new Set<string>();
 const result=await runRelationReview(prompt,sources,'u_0',async(id,p)=>{
  calls.add(id);const has=(i:number)=>JSON.parse(p.userPrompt).coverage.positions.includes(i);
  return has(1)&&has(40)?{status:'NEEDS_REVIEW',issues:[{sourceId:'s0',evidenceRefs:[{source:'WORKSHOP',sourceId:'s39'}]}]}:{status:'PASS',issues:[]};
 },limit);
 assert.equal(result.status,'NEEDS_REVIEW');assert.equal(result.issues.length,1);
 assert.equal(calls.size,parts.length);
 await assert.rejects(runRelationReview(prompt,sources,'u_0',async()=>({status:'NEEDS_REVIEW',issues:[{sourceId:'s39'}]}),limit),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 await assert.rejects(runRelationReview(prompt,sources,'u_1',async()=>({status:'PASS',issues:[{}]}),limit),{code:'AUTHORING_REVIEW_INCONSISTENT'});
});

test('R8 V02/V07 · reanudar solo el mensaje antiguo y verificado, sin saldo incierto ni replay',()=>{
 const base={tenantId:'A',draftId:'d',baseRevision:3,requestHash:'r',operationId:'op',pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION};
 const seal=(v:any)=>sealReviewUnitCheckpoint({...base,...v});
 const operation:any={...base,id:'op',scope:'FULL',status:'FAILED',stage:'COHERENCE_REVIEW',progress:{totalItems:4,phaseIndex:0,itemIndex:0,errorCode:'AUTHORING_PROMPT_CONTEXT_EXCEEDED'}};
 const items=Array.from({length:4},(_,i)=>({id:'q'+i}));
 const bounds={calls:50,tokens:1000000,costUsd:1,repairsPerUnit:2,repairsGlobal:3,reportsPerUnit:3};
 const metric=estimateAuthoringPrompt({...incident,unit:'a'.repeat(24)+'_0',unitGroup:'RELATIONS',inputLimitBasis:'LOCAL_OUTPUT_MULTIPLIER',userPrompt:'z'.repeat(212359)});
 const cp:any={partialCandidate:{phases:[{items}]},designRecovery:seal({state:'VALIDATED',reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,value:{phasePlan:[{}]},sourceHash:authoringBudgetHash({phasePlan:[{}]})}),
  executionBudget:seal({budget:{version:1,entries:[],limits:bounds}}),
  authoringPromptDiagnostics:seal({kind:'AUTHORING_PROMPT_DIAGNOSTICS',version:1,entries:[metric]})};
 items.forEach((item,q)=>cp[reviewUnitCheckpointKey(item.id)]=seal({itemId:item.id,phaseIndex:0,itemIndex:q,
  reviewContractVersion:AUTHORING_REVIEW_CONTRACT_VERSION,normalizedItem:item,reviewState:'PASS',checkpointState:'VERDICT'}));
 const project=(changes:any={},overrides:any={})=>projectAuthoringOperation({...operation,...overrides},{...cp,...changes}).progress;
 const ok=project();assert.equal(ok.relationRecovery.verified,4);assert.equal(ok.resumeAvailable,true);assert.equal(ok.phaseIndex,undefined);
 assert.equal(project({relationRecovery:{}}).resumeAvailable,false);
 const edited=structuredClone(cp.partialCandidate);
 edited.phases[0].items[2].hints=['Pista posterior a la firma'];
 const modified=project({partialCandidate:edited});
 assert.equal(modified.relationRecovery.verified,3);assert.equal(modified.resumeAvailable,false);
 assert.equal(project({designRecovery:seal({...cp.designRecovery,reviewContractVersion:0})}).resumeAvailable,false);
 assert.equal(project({[reviewUnitCheckpointKey('q2')]:{}}).resumeAvailable,false);
 assert.equal(project({},{tenantId:'B'}).resumeAvailable,false);
 assert.equal(project({executionBudget:seal({budget:{version:1,limits:bounds,entries:[{state:'RESERVED',group:'x',tokens:4,costUsd:.1}]}})}).resumeAvailable,false);
 assert.equal(project({authoringPromptDiagnostics:seal({kind:'AUTHORING_PROMPT_DIAGNOSTICS',version:1,entries:[{...metric,inputLimitBasis:'LOCAL_CONFIGURED_LIMIT'}]})}).resumeAvailable,false);
});

test('R8 V06 · detectar un ciclo entre fases antes de consultar a la IA',async()=>{
 const {validateActivityPlan}=await import('../src/application/authoring/generation.service.ts');
 const plan=(id:string,prior:string[])=>({itemCount:1,difficultyBand:'FOUNDATION',activities:[{
  activityId:id,role:'FOUNDATION',purpose:'Identificar '+id,cognitiveOperation:'identificar',prerequisiteActivityIds:prior,
  evidenceUnits:[{id:'e'+id,description:'Evidencia de '+id}],criterionIds:['k']}]});
 const verify=(prior:string[])=>validateActivityPlan({phasePlan:[plan('a',prior),plan('b',['a'])]},[{id:'k'}],{},{}).issues.filter(s=>s.includes('ciclos'));
 assert.deepEqual(verify([]),[]);
 assert.match(verify(['b'])[0],/fase 1, actividad 1/);
});
