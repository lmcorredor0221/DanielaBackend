import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.js';
const root='phasePlan[0].activities[0]';
const value=()=>({phasePlan:[{activities:[{activityId:'act_1',preparation:{support:'Se ofrecerá una tabla de datos.'},
 responseDemand:{product:'Interpreta los datos y produce una conclusión.'},evidenceUnits:[{id:'ev_1',description:'Conclusión propia obtenida de los datos.'}]}]}]});
function finding(v:any,kind:string){const a=v.phasePlan[0].activities[0];return {
 planPreparation:{kind,supportKind:kind==='EXPOSURE'?'TARGET_SOLUTION':'RESOURCE',relation:kind==='EXPOSURE'?'ASSESSED_PRODUCT':kind==='UNCERTAIN'?'UNDETERMINED':'BACKGROUND'},
 path:root+'.preparation.support',quote:a.preparation.support,message:'Diagnóstico de la preparación de esta actividad.',
 evidenceRefs:[{source:'PLAN',path:root+'.responseDemand.product',quote:a.responseDemand.product},
 {source:'PLAN',path:root+'.evidenceUnits[0].description',quote:a.evidenceUnits[0].description}]};}
const review=(issue:any)=>({status:'NEEDS_REVIEW',issues:[issue]});
test('P11 historical reports remain untouched and are rejected as untyped before a repair',async()=>{
 const trace=JSON.parse(fs.readFileSync('test/fixtures/authoring/plan-preparation.json','utf8'));
 for(const recorded of trace.stages.filter((s:any)=>s.stage==='DESIGN_REVIEW')){
  const before=JSON.stringify(recorded);let calls=0;
  await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:recorded.reviewContext.content,context:recorded.reviewContext.context,
   run:async stage=>{assert.equal(stage,'DESIGN_REVIEW');calls++;return structuredClone(recorded.output.review);}}),
   (error:any)=>error.code==='AUTHORING_REVIEW_INCONSISTENT'&&error.issues.some((i:any)=>i.reason.includes('plan-preparation')));
  assert.equal(calls,2);assert.equal(JSON.stringify(recorded),before);
 }
});
test('P11 future materialization is deferred without consuming a repair; uncertainty stays visible',async()=>{
 for(const kind of ['FUTURE_MATERIALIZATION','UNCERTAIN']){
  let calls=0;const v=value();const out=await ensurePedagogicalQuality({mode:'PLAN',value:v,context:{},run:async stage=>{
   assert.equal(stage,'DESIGN_REVIEW');calls++;return review(finding(v,kind));}});
  assert.equal(calls,1);assert.equal(out.repaired,false);assert.equal(out.issues[0].severity,'WARN');
  assert.equal(out.issues[0].deferTo,'WORKSHOP_REVIEW');assert.equal(out.issues[0].planPreparation.kind,kind);
 }
});
test('P11 review prompt carries the preparation protocol once and records its typed format',async()=>{
 await ensurePedagogicalQuality({mode:'PLAN',value:value(),context:{},run:async(_stage,_unit,prompt)=>{
  const input=JSON.parse(prompt.userPrompt);
  assert.equal((`${prompt.systemPrompt}\n${prompt.userPrompt}`.match(/En PLAN usa planPreparation=/g)||[]).length,1);
  assert.match(input.format.review.issues[0].planPreparation.kind,/FUTURE_MATERIALIZATION/);
  return {status:'PASS',issues:[]};
 }});
});
test('P11 different typed defects on the same field can be repaired while preserving unrelated fields',async()=>{
 let current=value(),round=0,repairs=0;const initial=structuredClone(current);
 const out=await ensurePedagogicalQuality({mode:'PLAN',value:current,context:{},maxRepairs:2,run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){
   repairs++;current=structuredClone(JSON.parse(prompt.userPrompt).content);
   current.phasePlan[0].activities[0].preparation.support=repairs===1?'La conclusión evaluada se entrega al estudiante.':'Regla general y datos que permiten construir una conclusión propia.';
   current.phasePlan[0].activities[0].responseDemand.product='Cambio ajeno no autorizado';return current;
  }
  const request=JSON.parse(prompt.userPrompt);current=request.content;
  if(round===1){assert.equal(request.repairDecisions[0].kind,'MISSING_INTENT');assert.notEqual(request.repairDecisions[0].beforeHash,request.repairDecisions[0].afterHash);}
  return round++===0?review(finding(current,'MISSING_INTENT')):round===2?review(finding(current,'EXPOSURE')):{status:'PASS',issues:[]};
 }});
 assert.equal(repairs,2);assert.equal(round,3);assert.equal(out.issues.length,0);
 assert.deepEqual(out.value.phasePlan[0].activities[0].responseDemand,initial.phasePlan[0].activities[0].responseDemand);
});
test('P11 unchanged, superficially changed and cyclic repairs stop without accepting a candidate',async()=>{
 for(const mode of ['unchanged','superficial','cycle']){
  const v=value();let rounds=0,repairs=0;
  await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:v,context:{},maxRepairs:3,run:async(stage,_unit,prompt)=>{
   const content=JSON.parse(prompt.userPrompt).content;
   if(stage==='PEDAGOGICAL_REPAIR'){
    repairs++;content.phasePlan[0].activities[0].preparation.support=mode==='unchanged'||repairs===2?v.phasePlan[0].activities[0].preparation.support:'Se ofrecerá otra tabla de datos.';return content;
   }
   return review(finding(content,mode==='cycle'&&rounds++>0?'EXPOSURE':'MISSING_INTENT'));
  }}),(error:any)=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'||error.code==='AUTHORING_PEDAGOGICAL_REPAIR_REGRESSION');
  assert.equal(repairs,mode==='cycle'?2:1);
 }
});
test('P11 exposure needs assessed-product evidence from the same activity; inconsistent report gets one correction',async()=>{
 const v=value();const bad=finding(v,'EXPOSURE');bad.evidenceRefs=bad.evidenceRefs.filter(r=>!r.path.includes('evidenceUnits'));
 let reviews=0,repairs=0;
 const out=await ensurePedagogicalQuality({mode:'PLAN',value:v,context:{},run:async(stage,_unit,prompt)=>{
  if(stage==='PEDAGOGICAL_REPAIR'){repairs++;throw Error('No content repair expected');}
  reviews++;if(reviews===1)return review(bad);
  assert.ok(JSON.parse(prompt.userPrompt).citationRules.rejectedReview);return review(finding(v,'UNCERTAIN'));
 }});
 assert.equal(reviews,2);assert.equal(repairs,0);assert.equal(out.issues[0].severity,'WARN');
});
test('P11 typed diagnosis cannot carry an incompatible legacy action or foreign demand',async()=>{
 for(const defect of ['action','foreign']){
  const v=value(),issue:any=finding(v,'FUTURE_MATERIALIZATION');
  if(defect==='action')issue.code='UNPREPARED_DEMAND';
  else issue.evidenceRefs=issue.evidenceRefs.filter((r:any)=>!r.path.endsWith('responseDemand.product'));
  let calls=0;
  await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:v,context:{},run:async stage=>{
   assert.equal(stage,'DESIGN_REVIEW');calls++;return review(issue);
  }}),{code:'AUTHORING_REVIEW_INCONSISTENT'});assert.equal(calls,2);
 }
});
test('P11 a repair omitting support reaches structural validation instead of crashing its audit hash',async()=>{
 let repairs=0;const v=value();
 await assert.rejects(ensurePedagogicalQuality({mode:'PLAN',value:v,context:{},maxRepairs:1,
  validate:current=>current.phasePlan[0].activities[0].preparation.support?[]:['Falta support obligatorio.'],
  run:async(stage,_unit,prompt)=>{
   const content=JSON.parse(prompt.userPrompt).content;
   if(stage==='PEDAGOGICAL_REPAIR'){repairs++;delete content.phasePlan[0].activities[0].preparation.support;return content;}
   return review(finding(content,'MISSING_INTENT'));
  }}),(error:any)=>error.code==='AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'&&error.issues.includes('Falta support obligatorio.'));
 assert.equal(repairs,1);
});
