import test from 'node:test';
import assert from 'node:assert/strict';
import { LearningGapsQuery, summarizeGaps } from '../dist/application/evaluation/learning-gaps.js';

const link=id=>({id,name:id});
const links={competencies:[link('science')],concepts:[link('plants')],objectives:[link('compare')],criteria:[link('controls')]};
const item={assignmentId:'garden',itemId:'q2',title:'Comparación',links};
const gap={sourceItemId:'q2',diagnosis:'NOT_ACHIEVED',criterionIds:['rubric-1']};
const observation=(studentId,overrides={})=>({
  assignmentId:'garden',itemId:'q2',sessionId:'s-'+studentId,sessionStatus:'COMPLETED',studentId,
  evaluationId:'e-'+studentId,published:true,status:'INCORRECT_EXHAUSTED',planStatus:'ACTIVE',
  pending:false,gaps:[gap],helps:3,level:0,...overrides
});

test('Una persona con dos dificultades cuenta una vez. El apoyo sin diagnóstico no crea brecha.',()=>{
  const pond={...item,assignmentId:'pond',links:{...links,criteria:[link('food-web')]}};
  const r=summarizeGaps([item,pond],[
    observation('t',{planStatus:'AWAITING_APPROVAL',hasDraft:true}),
    observation('t',{assignmentId:'pond',sessionId:'other',status:'CORRECT',helps:2,level:1,gaps:[{...gap,diagnosis:'ACHIEVED_ASSISTED'}]}),
    observation('m',{status:'CORRECT',helps:1,gaps:[],planStatus:'COMPLETED'})
  ]);
  assert.equal(r.counts.affected,1);
  assert.deepEqual(r.focuses.map(f=>f.state),['understanding','autonomy']);
  assert.equal(r.focuses[0].denominator,2);
  assert.equal(r.focuses[0].refs[0].level,0);
  assert.equal(r.focuses[0].refs[0].hasDraft,true);
  assert.equal(r.focuses[1].refs[0].level,1);
});

test('Denominador completo después de la primera página, recurrencia y umbral vigente por criterio',()=>{
  const other={...item,assignmentId:'other'};
  const list=Array.from({length:28},(_,i)=>observation('p'+i,i===0||i===27?{}:{gaps:[],status:'CORRECT',helps:0}));
  list.push(observation('p0',{assignmentId:'other',sessionId:'repeat'}));
  const r=summarizeGaps([item,other],list);
  const [f]=r.focuses;
  assert.equal(f.denominator,28);assert.equal(f.count,2);
  assert.equal(f.repeated,true);assert.equal(f.sources.length,2);assert.equal(f.common,false);
  assert.equal(summarizeGaps([item,other],list,{cohortMinLearners:2,cohortMinPrevalenceBps:500}).focuses[0].common,true);
  assert.deepEqual(f.refs.map(r=>r.studentId),['p0','p27','p0']);
});

test('Una sesión abierta se cuenta una vez y las pendientes o reemplazadas no se clasifican como brechas',()=>{
  const other={...item,itemId:'q1'};
  const r=summarizeGaps([item,other],[
    observation('t',{sessionStatus:'ACTIVE',published:false}),
    observation('t',{itemId:'q1',sessionStatus:'ACTIVE',published:false}),
    observation('l',{pending:true}),observation('v',{published:false}),
    observation('s',{planStatus:'SUPERSEDED'}),observation('m',{planStatus:'COMPLETED'})
  ]);
  assert.equal(r.counts.ongoing,1);assert.equal(r.counts.affected,0);
  assert.deepEqual(r.focuses.map(f=>[f.state,f.count]),[['review',2],['progress',1],['history',1]]);
});

test('No se distribuye una brecha entre objetivos ambiguos. Un componente identificado admite atribución parcial.',()=>{
  const shared={...item,links:{...links,objectives:[link('compare'),link('predict')]}};
  const r=summarizeGaps([shared],[observation('s'), observation('m',{status:'CLOSED_ASSESSED',
    gaps:[{...gap,gapType:'PARTIAL',componentId:'c1',learningObjectiveIds:['compare']}]}),observation('u',{gaps:[{...gap,conceptIds:['foreign']}]})]);
  assert.equal(r.counts.affected,1);
  assert.equal(r.focuses[0].refs[0].partial,true);
  assert.equal(r.focuses[0].links.criteria[0].id,'controls');
  assert.equal(r.focuses[1].count,2);
});

const principal={tenantId:'school',role:'docente',userId:'teacher'};
function poolFor({enrolled=5,grant='CURRENT_ASSIGNMENT',minK=5}={}){
  const calls=[];
  const client={release(){},async query(sql,args){
    calls.push({sql,args});
    if(sql.includes('FROM section_teacher_assignments')&&!sql.includes('WITH latest'))
      return {rows:[{grantKind:grant,validFrom:1,validTo:grant==='CURRENT_ASSIGNMENT'?null:2}]};
    if(sql.includes(' AS enrolled'))return {rows:[{enrolled,subject_id:'science',offering_id:'course',scope_resolution:'RESOLVED',scheme:{cuts:[{id:'term',name:'Corte 1'}]}}]};
    if(sql.includes('tenant_analytics_thresholds'))return {rows:[{min_k_anonymity:minK}]};
    if(sql.includes('FROM enrollments en JOIN users'))return {rows:Array.from({length:enrolled},(_,i)=>({
      id:'p'+i,name:'Persona '+i,competency:'Science',competencyId:'c',current_level:0,status:i?'CONFIRMED_TEACHER':'INSUFFICIENT_EVIDENCE',
      independent_evidence_count:i?1:0,assisted_evidence_count:0,history:[]}))};
    return {rows:[]};
  }};
  return {calls,connect:async()=>client};
}

test('Acceso limitado al docente vigente y umbral configurado antes de leer nombres o respuestas',async()=>{
  for(const role of ['admin','estudiante']){
    const pool=poolFor();
    await assert.rejects(new LearningGapsQuery(pool).read({...principal,role},'s'),{status:404});
    assert.equal(pool.calls.length,0);
  }
  const former=poolFor({grant:'HISTORICAL'});
  await assert.rejects(new LearningGapsQuery(former).read(principal,'s'),{status:404});
  const small=poolFor({minK:6});
  assert.deepEqual(await new LearningGapsQuery(small).read(principal,'s',{assignmentId:'a',itemId:'b'}),{sectionId:'s',isSuppressed:true});
  assert.ok([...small.calls,...former.calls].every(c=>!c.sql.includes('workshop_item_responses')&&!c.sql.includes('JOIN users')));
});

test('Carga por lotes, distingue sin evidencia y nivel cero y omite respuestas privadas en el resumen',async()=>{
  const sizes=[];
  for(const enrolled of [5,35]){
    const pool=poolFor({enrolled});
    const r=await new LearningGapsQuery(pool).read(principal,'section');
    assert.equal(r.students.length,enrolled);assert.equal(r.students[0].levels[0].level,null);
    assert.equal(r.students[1].levels[0].level,0);
    assert.ok(pool.calls.every(c=>!c.sql.includes('workshop_item_responses')&&!c.sql.includes('expectedSolution')));
    sizes.push(pool.calls.length);
  }
  assert.equal(sizes[0],sizes[1]);
  await assert.rejects(new LearningGapsQuery(poolFor()).read(principal,'section',{cutId:'foreign'}),{status:404});
});

test('Proyección opcional limitada a la oferta autorizada y sin crecimiento de consultas por persona',async()=>{
 const restricted=poolFor({minK:6});
 const hidden=await new LearningGapsQuery(restricted).read(principal,'s',{map:'1'});
 assert.deepEqual(hidden,{sectionId:'s',isSuppressed:true});
 assert(!restricted.calls.some(c=>c.sql.includes('FROM competencies')||c.sql.includes('JOIN users')));
 const former=poolFor({grant:'HISTORICAL'});
 await assert.rejects(new LearningGapsQuery(former).read(principal,'s',{map:'1'}),{status:404});
 const legacy=await new LearningGapsQuery(poolFor()).read(principal,'s');
 assert(!('learningMap' in legacy));
 const queries=[];
 for(const enrolled of [5,35]){
  const pool=poolFor({enrolled});
  const projected=await new LearningGapsQuery(pool).read(principal,'s',{map:'1'});
  assert.deepEqual(projected.learningMap,{questions:[],rows:[]});
  assert.deepEqual(projected.counts,legacy.counts);
  const catalog=pool.calls.find(c=>c.sql.includes('FROM competencies WHERE'));
  assert.deepEqual(catalog.args,['school','science','OFFER:course']);
  assert(!pool.calls.some(c=>c.sql.includes('workshop_item_responses')));
  queries.push(pool.calls.length);
 }
 assert.equal(queries[0],queries[1]);
});
