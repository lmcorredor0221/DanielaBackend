import test from 'node:test';
import assert from 'node:assert/strict';
import {validateGenerationTarget,dependencyImpactForTarget} from '../src/application/authoring/generation.service.ts';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.ts';

const item=(id:string,activityId=id)=>({id,question:id,activityPlan:{activityId,prerequisiteActivityIds:[],preparation:{contextActivityIds:[]}}});
const config={pedagogicalDesignVersion:2,phases:[{items:[item('q0'),item('q1')]},{items:[item('q2')]}]};

test('C09-03 target validation requires identity and a current destination',()=>{
 assert.doesNotThrow(()=>validateGenerationTarget(config,'ITEM',{targetPhaseIndex:0,itemAction:'ADD',expectedRevision:1}));
 assert.doesNotThrow(()=>validateGenerationTarget(config,'ITEM',{targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'q1',expectedRevision:1}));
 assert.throws(()=>validateGenerationTarget(config,'ITEM',{targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'absent'},[]),{code:'AUTHORING_TARGET_ITEM_NOT_FOUND'});
 assert.throws(()=>validateGenerationTarget(config,'ITEM',{targetPhaseIndex:2,itemAction:'ADD'},[]),{code:'AUTHORING_TARGET_PHASE_NOT_FOUND'});
 assert.throws(()=>validateGenerationTarget(config,'PHASES',{targetPhaseIndex:2},[]),{code:'AUTHORING_TARGET_PHASE_NOT_FOUND'});
 assert.throws(()=>validateGenerationTarget(config,'ITEM',{targetPhaseIndex:0,itemAction:'REPLACE',targetItemId:'q1'},['phases']),{code:'AUTHORING_SCOPE_LOCKED'});
});

test('C09-03 reports downstream dependencies without mutating or regenerating them',()=>{
 const base=structuredClone(config);base.phases[1].items[0].contextDependencyIds=['q1'];
 base.phases[1].items[0].activityPlan.prerequisiteActivityIds=['q1'];
 const effective=structuredClone(base);effective.phases[0].items[1].question='q1 nuevo';
 const impacts=dependencyImpactForTarget(base,effective,'ITEM',0,'q1');
 assert.deepEqual(impacts,[{itemId:'q2',phaseIndex:1,dependsOn:['q1']}]);
 assert.equal(base.phases[0].items[1].question,'q1');
 assert.deepEqual(dependencyImpactForTarget(base,effective,'ITEM',0),[]);
});

test('P2b-03 local review prompt retains effective scope, destination and protected fields',async()=>{
 let trace:any;
 const generationContract={version:1,scope:'ITEM',baseRevision:1,lockedFields:['rubricCriteria'],
  target:{phaseIndex:1,phaseId:'phase_target',itemAction:'REPLACE',itemIndex:0,itemId:'q_target'},output:{phaseCount:1,itemCount:1}};
 await ensurePedagogicalQuality({mode:'WORKSHOP',scope:'ITEM',lockedFields:['rubricCriteria'],targetItem:{phaseIndex:1,itemIndex:0},
  generationContract,reviewUnit:{kind:'ITEM',id:'q_target'},context:{},maxRepairs:0,
  value:{title:'Taller focal',objective:'Resolver una igualdad.',rubricCriteria:[{id:'crit1',name:'Resolución',weight:100}],
   phases:[{name:'Entrada',items:[]},{name:'Aplicación',items:[{id:'q_target',question:'Resuelve x + 2 = 5.',scenario:'Una igualdad mantiene el mismo valor en ambos lados.',
    expectedSolution:'x = 3',explanation:'Resta 2 a ambos lados.',hints:['Identifica la operación inversa.']}]}]},
  run:async(stage,unit,prompt)=>{
   assert.equal(stage,'COHERENCE_REVIEW');trace=JSON.parse(prompt.userPrompt);
   return {status:'PASS',issues:[]};
  }} as any);
 assert.equal(trace.scope,'ITEM');
 assert.deepEqual(trace.targetItem,{phaseIndex:1,itemIndex:0});
 assert.deepEqual(trace.reviewUnit,{kind:'ITEM',id:'q_target'});
 assert.deepEqual(trace.lockedFields,['rubricCriteria']);
 assert.deepEqual(trace.generationContract,generationContract);
 assert.match(trace.evidenceTraceability,/assessmentSpec\.requirements\[\]\.evidenceIds/);
 assert.match(trace.evidenceTraceability,/requirement\.id/);
 assert.match(trace.evidenceTraceability,/segmentId/);
 assert.match(trace.evidenceTraceability,/no interpretes una unidad compartida como doble crédito/i);
 assert.match(trace.evidenceTraceability,/requirementIds/);
 assert.match(trace.evidenceTraceability,/evidenceReuse=REQUIRE_DISTINCT.*ALLOW_REUSE/);
 assert.match(trace.evidenceTraceability,/doble puntuación indebida/);
});
