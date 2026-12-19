import test from 'node:test';
import assert from 'node:assert/strict';
import {defaults,masteryRows} from '../dist/application/evaluation/mastery.js';
import {publicationDiagnosis} from '../dist/application/evaluation/mastery-publication.js';
import {deriveRemediationDiagnosis} from '@plataforma/domain';

function publish(series,overrides={},edit=()=>{}){
 const settings={...defaults,recoveryMode:'auto',...overrides};
 const link=[{id:'k',name:'Intersección'}];
 const items=series.map((_,i)=>({graded:true,assignmentId:'a'+i,itemId:'i'+i,
  links:{criteria:link,competencies:link,objectives:link,concepts:link}}));
 const obs=items.map(({assignmentId,itemId},i)=>({assignmentId,itemId,studentId:'s',sessionStatus:'COMPLETED',
  status:series[i]===4?'INCORRECT_EXHAUSTED':'CORRECT',helps:series[i],published:true,assessedAt:i+1,gaps:[]}));
 edit(items,obs);
 const assignment=items.at(-1).assignmentId;
 const source=obs.filter(o=>o.assignmentId===assignment).map(o=>({itemId:o.itemId,status:o.status,
  highestDeliveredLevel:o.helps,cycleIndex:o.helps,evidenceId:'ev'+o.itemId,
  curriculum:{competencyIds:['c'],curriculumCriterionIds:['k']}}));
 const diagnosis=deriveRemediationDiagnosis({items:source});
 const rows=masteryRows(items,obs,settings);
 const trace=publicationDiagnosis(diagnosis,rows,source,assignment,settings,7);
 return {diagnosis,trace};
}

test('Ávila 9A · la publicación convierte 1 de 4 aciertos autónomos en una verificación atribuible',()=>{
 const {diagnosis:d,trace}=publish([1,0,2,2]);
 assert.equal(d.planStatus,'ACTIVE');
 assert.equal(d.achievedItems.length,0);
 assert.equal(d.confirmedGaps.length,1);
 assert.equal(d.confirmedGaps[0].diagnosis,'ACHIEVED_ASSISTED');
 assert.equal(d.confirmedGaps[0].gapType,'AUTONOMY');
 assert.deepEqual(d.confirmedGaps[0].criterionIds,['k']);
 assert.equal(d.confirmedGaps[0].evidenceId,'evi3');
 assert.equal(trace.revision,7);
 assert.equal(trace.autonomy,50);
 assert.deepEqual(trace.criteria[0].counts,[1,1,2,0,0]);
 assert.equal(trace.criteria[0].action,'workshop');
 assert.equal(trace.criteria[0].points,325);
 assert.equal(trace.criteria[0].evidence.length,4);
});

test('El límite es estricto, se aplica la regla versionada y se respeta revisión docente',()=>{
 for(const series of [[2],[2,2],[2,0,0,2],[0,0,1]]) {
  assert.equal(publish(series).diagnosis.confirmedGaps.length,0);
 }
 assert.equal(publish([1,0,2,2],{autonomy:25}).diagnosis.confirmedGaps.length,0);
 assert.equal(publish([1,0,2,2],{minimum:5}).diagnosis.confirmedGaps.length,0);
 const approved=publish([1,0,1,1],{verify:'review',recoveryMode:'off'});
 assert.equal(approved.trace.criteria[0].action,'review');
 assert.equal(approved.diagnosis.confirmedGaps.length,1);
});

test('Se excluyen pendientes, apoyos activos, verificaciones anteriores y evidencia no atribuible',()=>{
 for(const edit of [
   (i,o)=>{o[1].pending=true},
   (i,o)=>{o[0].gaps=[{}];o[0].hasTutor=true},
   (i,o)=>{o[0].verifiedAt=3},
   (i,o)=>{i[2].graded=false},
   (i,o)=>{o[0].published=false},
   (i,o)=>{i[2].links.criteria=[...i[2].links.criteria,{id:'b',name:'Otro'}]},
   (i,o)=>{o[2].assessedAt=0},
 ]){
  assert.equal(publish([1,0,2],{},edit).diagnosis.confirmedGaps.length,0);
 }
});

test('Una obligación por criterio en el mismo taller y los errores conservan su diagnóstico',()=>{
 const d=publish([1,0,2,2],{},(i,o)=>{i[2].assignmentId=o[2].assignmentId='a3'}).diagnosis;
 assert.equal(d.confirmedGaps.length,1);
 assert.equal(d.achievedItems.length,1);
 assert.equal(d.confirmedGaps[0].sourceItemId,'i3');
 const bad=publish([0,4,4]);
 assert.equal(bad.diagnosis.confirmedGaps[0].diagnosis,'NOT_ACHIEVED');
 assert.equal(bad.trace.criteria[0].action,'both');
});

test('Varios criterios conservan su propia evidencia y nunca se copia una ayuda a otra pregunta',()=>{
 const settings={...defaults,recoveryMode:'auto'};
 const items=['a','b','c'].map(itemId=>({itemId,status:'CORRECT',highestDeliveredLevel:2,cycleIndex:2,
  evidenceId:'ev'+itemId,curriculum:{curriculumCriterionIds:[itemId]}}));
 const diagnosis=deriveRemediationDiagnosis({items});
 const rows=items.map(({itemId:id})=>{
  const evidence=[1,0,2].map((category,i)=>({category,assignmentId:'a'+i,itemId:id,criterion:id,at:i+1}));
  return {id,axis:'criteria',state:'Verificar autonomía',action:'workshop',counts:[1,1,1,0,0],ok:3,assisted:2,evidence};
 });
 items[2].curriculum.curriculumCriterionIds.push('a');
 publicationDiagnosis(diagnosis,rows,items,'a2',settings,3);
 assert.deepEqual(diagnosis.confirmedGaps.map(g=>[g.sourceItemId,g.criterionIds]),[['a',['a']],['b',['b']]]);
 assert.deepEqual(diagnosis.achievedItems.map(g=>g.sourceItemId),['c']);
});

test('Se conserva la pregunta asistida si el criterio termina con otro acierto autónomo',()=>{
 const {diagnosis}=publish([1,2,2,0],{},(i,o)=>{i[2].assignmentId=o[2].assignmentId='a3'});
 assert.deepEqual(diagnosis.confirmedGaps.map(g=>g.sourceItemId),['i2']);
 assert.equal(diagnosis.achievedItems[0].diagnosis,'ACHIEVED_INDEPENDENT');
 assert.equal(publish([1,2,0]).diagnosis.confirmedGaps.length,0);
});
