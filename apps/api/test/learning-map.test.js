import test from 'node:test';
import assert from 'node:assert/strict';
import { buildLearningMap } from '../dist/application/evaluation/learning-map.js';
import { classifyObservation, evaluatedObservation, summarizeGaps } from '../dist/application/evaluation/learning-gaps.js';

const link=id=>({id,name:id});
const links={competencies:[link('c')],concepts:[link('x')],objectives:[link('o')],criteria:[link('k')]};
const item={assignmentId:'a',itemId:'p',number:1,title:'Una pregunta',links};
const students=[0,1,2,3,null].map((level,id)=>({id:String(id),levels:[{id:'c',level}]}));
const obs=(id,extra={})=>({studentId:String(id),sessionId:'s'+id,assignmentId:'a',itemId:'p',sessionStatus:'COMPLETED',
  status:'CORRECT',published:true,pending:false,gaps:[],helps:0,assessedAt:100,...extra});
const unmet={status:'INCORRECT_EXHAUSTED',planStatus:'ACTIVE',gaps:[{diagnosis:'NOT_ACHIEVED'}]};
function project(evidence,items=[item],roster=students){
  return buildLearningMap(items,evidence,roster,{...links,concepts:[{id:'x',text:'Revised'},{id:'other',text:'Nuevo'}]},classifyObservation,evaluatedObservation);
}
const row=(m,id)=>m.rows.find(r=>r.id===id);

test('Cada dimensión separa ausencia de evidencia, ayuda y nivel cero. Se conserva el idioma de la publicación.',()=>{
 const m=project([obs(0,unmet),obs(1,{helps:1}),obs(2,{answer:'privado'}),obs(3,{pending:true}),obs(4,{sessionStatus:'ACTIVE'})]);
 assert.deepEqual(row(m,'c').distribution,[1,1,1,1,1]);
 for(const id of ['x','o','k']){
  assert.deepEqual(row(m,id).distribution,[1,1,1,2]);
  assert.equal(row(m,id).closed,3);
  assert.equal(row(m,id).expected,5);
 }
 assert.equal(row(m,'x').name,'x');
 assert.equal(row(m,'other').name,'Nuevo');
 assert.equal(row(m,'other').expected,0);
 assert.doesNotMatch(JSON.stringify(m),/privado|answer/);
});

test('La última evidencia válida reemplaza el intento anterior por criterio. Otro criterio pendiente prevalece.',()=>{
 const later={...item,assignmentId:'b',recipients:2};
 const another={...item,itemId:'p2',links:{...links,criteria:[link('k2')]}};
 const input=[obs(1,{...unmet,itemId:'p2'}),obs(1,{assignmentId:'b',assessedAt:120}),obs(1,unmet),
  obs(2,{...unmet,assignmentId:'b',assessedAt:120,published:false}),obs(2,{helps:1})];
 const m=project(input,[item,later,another]);
 assert.deepEqual(row(m,'k').distribution,[1,1,0,3]);
 assert.deepEqual(row(m,'x').distribution,[0,1,1,3]);
 assert.equal(row(m,'k').expected,7);
 const summary=summarizeGaps([later],[obs(1,{...unmet,assignmentId:'b'})]);
 assert(!('recipients' in summary.focuses[0].sources[0]));
 assert.deepEqual(row(m,'o').questions,[0,1,2]);
 assert.deepEqual(project(input.reverse(),[item,later,another]),m);
});

test('Vínculos ambiguos no propagan un error. Un componente parcial permite una atribución concreta.',()=>{
 const shared={...item,links:{...links,objectives:[link('o'),link('otherGoal')]}};
 const m=project([obs(0,unmet),obs(1,{...unmet,status:'CLOSED_ASSESSED',gaps:[{diagnosis:'NOT_ACHIEVED',learningObjectiveIds:['o'],gapType:'PARTIAL'}]})],[shared]);
 assert.deepEqual(row(m,'o').distribution,[0,0,1,4]);
 assert.deepEqual(row(m,'otherGoal').distribution,[0,0,0,5]);
});

test('La distribución no depende de la primera página ni inventa una brecha común fuera del umbral',()=>{
 const roster=Array.from({length:30},(_,i)=>({id:String(i),levels:[]}));
 for(const n of [5,6]){
  const rows=roster.map(({id})=>obs(id,Number(id)>=30-n?unmet:{}));
  assert.deepEqual(row(project(rows,[item],roster),'k').distribution,[30-n,0,n,0]);
  assert.equal(summarizeGaps([item],rows).focuses[0].common,n===6);
 }
});
