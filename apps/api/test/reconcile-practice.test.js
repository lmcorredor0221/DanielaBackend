import test from 'node:test';
import assert from 'node:assert/strict';
import { inheritedScheme } from '../dist/application/remediation/cut-links.js';
import { resolveEvidence } from '../dist/application/remediation/reconcile-practice.js';
import { summarizeGaps } from '../dist/application/evaluation/learning-gaps.js';

const curriculum={competencyIds:['a'],conceptIds:['b'],learningObjectiveIds:['c'],curriculumCriterionIds:['d']};
const sources=[{itemId:'q',curriculum}];
const gap={sourceItemId:'q',criterionIds:['rubric'],diagnosis:'NOT_ACHIEVED'};
const root={sourceItemId:'q',subItems:[{remediationItemId:'r'}]};
const evidence={itemId:'r',curriculum,status:'CORRECT',helps:0,diagnoses:['ACHIEVED_INDEPENDENT']};
const resolve=(item,roots=[root])=>resolveEvidence([gap],roots,sources,[{...evidence,...item}]);

test('La práctica guiada con tres pistas acompaña la transferencia sin sustituirla',()=>{
 const roots=[{...root,subItems:[...root.subItems,{remediationItemId:'nuevo'}]}];
 const practice={...evidence,helps:3,diagnoses:['ACHIEVED_ASSISTED']};
 const check={...evidence,itemId:'nuevo'};
 const run=items=>resolveEvidence([gap],roots,sources,items,['r']);
 assert.deepEqual(run([practice]),[]);
 assert.deepEqual(run([practice,check]),[{sourceItemId:'q',itemIds:['nuevo'],outcome:'INDEPENDENT'}]);
 assert.equal(run([practice,{...check,helps:1}])[0].outcome,'ASSISTED');
 assert.equal(resolveEvidence([gap],roots,sources,[practice,check])[0].outcome,'ASSISTED');
});

test('El corte sigue a la asignación origen de cada estudiante y no al filtro. Sin corte válido no se inventa uno',()=>{
  const scheme={cuts:[{id:'c1'},{id:'c2'}],assignmentCuts:{a:'c1',b:'c2',d:'removed',x:'c2'}};
  const copy=structuredClone(scheme);
  const links=[['z','x'],['x','a'],['y','b'],['u','other'],['v','d'],['loop','loop']].map(([assignmentId,sourceId])=>({assignmentId,sourceId}));
  const next=inheritedScheme(scheme,links);
  assert.deepEqual(next.assignmentCuts,{a:'c1',b:'c2',d:'removed',x:'c1',y:'c2',z:'c1'});
  assert.deepEqual(scheme,copy);
  assert.deepEqual(inheritedScheme(next,links),next);
});

test('La recuperación distingue autonomía, pistas y logro parcial independientemente de la nota',()=>{
  assert.equal(resolve({})[0].outcome,'INDEPENDENT');
  assert.equal(resolve({helps:1})[0].outcome,'ASSISTED');
  assert.equal(resolve({diagnoses:['ACHIEVED_ASSISTED']})[0].outcome,'ASSISTED');
  assert.equal(resolve({status:'CLOSED_ASSESSED',diagnoses:['ACHIEVED_INDEPENDENT','NOT_ACHIEVED']})[0].outcome,'UNMET');
  assert.equal(resolve({status:'INCORRECT_EXHAUSTED',helps:3})[0].outcome,'UNMET');
});

test('Una evidencia sin confirmar, ambigua o de otro criterio nunca acredita la raíz',()=>{
  for(const change of [{status:'REVIEW_REQUIRED'},{diagnoses:[]},{diagnoses:['UNRESOLVED']},
    {itemId:'foreign'},{curriculum:{...curriculum,conceptIds:['foreign']}},
    {curriculum:{...curriculum,curriculumCriterionIds:['rubric']}},{curriculum:{...curriculum,curriculumCriterionIds:[]}}]){
    assert.deepEqual(resolve(change),[]);
  }
  assert.deepEqual(resolveEvidence([gap,gap],[root],sources,[evidence]),[]);
  assert.deepEqual(resolveEvidence([gap],[root],[{itemId:'q',curriculum:{...curriculum,curriculumCriterionIds:['d','e']}}],[evidence]),[]);
});

test('Cada raíz requiere todos sus subítems y su resultado más débil prevalece',()=>{
  const combined={...root,subItems:[...root.subItems,{remediationItemId:'other'}]};
  assert.deepEqual(resolve({},[combined]),[]);
  const both=resolveEvidence([gap],[combined],sources,[evidence,{...evidence,itemId:'other',helps:1}]);
  assert.deepEqual(both,[{sourceItemId:'q',itemIds:['r','other'],outcome:'ASSISTED'}]);
});

const link=id=>[{id,name:id}];
const links={competencies:link('a'),concepts:link('b'),objectives:link('c'),criteria:link('d')};
const items=[{assignmentId:'original',itemId:'q',title:'Original',links},{assignmentId:'practice',itemId:'r',title:'Refuerzo',links}];
test('El último cierre visible retira la alerta anterior del mismo criterio sin reescribir el origen ni ocultar recaídas',()=>{
 const [source,practice]=student('x','INDEPENDENT');
 source.assessedAt=20;source.reconciliation.at=30;
 const earlier={...items[0],assignmentId:'before',title:'Previo'};
 const active={...source,...earlier,sessionId:'previous',assessedAt:10,planStatus:'ACTIVE',reconciliation:null};
 const list=[earlier,...items];
 const count=(...observations)=>summarizeGaps(list,observations).counts.affected;
 assert.equal(count(active,source,practice),0);
 assert.equal(active.planStatus,'ACTIVE');
 assert.equal(count(active,source),1);
 assert.equal(count({...active,assessedAt:40},source,practice),1);
 assert.equal(count({...active,studentId:'y'},source,practice),1);
 assert.equal(count(active,{...source,verifiedAt:30,reconciliation:null}),0);
 assert.equal(count(active,{...source,verifiedAt:30,published:false,reconciliation:null}),1);
 assert.equal(count({...active,gaps:[{...gap,gapType:'PARTIAL'}]},source,practice),1);
 const other={...earlier,links:{...links,criteria:link('other')}};
 assert.equal(summarizeGaps([other,...items],[source,practice,active]).counts.affected,1);
});
function student(id,outcome){
  const common={studentId:id,sessionStatus:'COMPLETED',pending:false,published:true};
  const practice={...common,...items[1],sessionId:'s'+id,evaluationId:'e'+id,helps:outcome==='ASSISTED'?1:0,
    level:outcome==='ASSISTED'?2:3,status:'CORRECT',gaps:[],planStatus:'COMPLETED'};
  const reconciliation={sessionId:practice.sessionId,assignmentId:practice.assignmentId,evaluationId:practice.evaluationId,
    results:[{sourceItemId:'q',itemIds:['r'],outcome}]};
  return [{...common,...items[0],sessionId:'base'+id,evaluationId:'prev'+id,level:0,helps:3,
    status:'INCORRECT_EXHAUSTED',gaps:[gap],planStatus:outcome==='INDEPENDENT'?'COMPLETED':'ACTIVE',reconciliation},practice];
}

test('El grupo pasa de comprensión a un caso individual con ayuda y dos cierres. Conserva la evidencia de origen',()=>{
  const rows=[...student('a','INDEPENDENT'),...student('b','ASSISTED'),...student('c','INDEPENDENT')];
  const before=structuredClone(rows);
  const {counts,focuses}=summarizeGaps(items,rows);
  assert.deepEqual(rows,before);
  assert.deepEqual(focuses.map(f=>[f.state,f.count,f.common]),[['autonomy',1,false],['history',2,false]]);
  assert.equal(counts.affected,1);
  assert.equal(focuses[0].denominator,3);
  const r=focuses[0].refs[0];
  assert.deepEqual([r.studentId,r.level,r.helps,r.evaluationId,r.followUp.evaluationId],['b',2,1,'prevb','eb']);
});

test('Las referencias privadas o pendientes no se proyectan. Una brecha propia del refuerzo se cuenta una vez',()=>{
  const [base,current]=student('x','ASSISTED');
  for(const change of [{published:false},{studentId:'other'},{pending:true},{evaluationId:'other'}]){
    const f=summarizeGaps(items,[base,{...current,...change}]).focuses[0];
    assert.equal(f.state,'understanding');
    assert.equal(f.refs[0].followUp,undefined);
  }
  const renewed={...current,planStatus:'ACTIVE',gaps:[{...gap,sourceItemId:'r',diagnosis:'ACHIEVED_ASSISTED'}]};
  const {focuses}=summarizeGaps(items,[base,renewed]);
  assert.equal(focuses.length,1);
  assert.equal(focuses[0].refs.length,1);
  assert.equal(focuses[0].refs[0].evaluationId,'ex');
});
