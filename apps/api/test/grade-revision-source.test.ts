import test from 'node:test';
import assert from 'node:assert/strict';
import { FinalEvaluation } from '../../../packages/domain/src/assessment/final-evaluation.entity.ts';
import { PgGradeRepository } from '../src/infrastructure/pg/grade.repo.ts';

const parameters={id:'evaluation',tenantId:'tenant',assignmentId:'assignment',studentId:'student',sessionId:'session',evalMode:'Manual' as const};
const manual=()=>FinalEvaluation.createFromProposal({...parameters,aiProposedLevel:null,aiConfidence:0,aiSuggestedScore:null,aiRationale:'Requiere revisión docente.'});

test('an absent manual proposal stays null and cannot become zero by approval or publication',()=>{
  const evaluation=manual();
  assert.equal(evaluation.toDto().aiSuggestedScore,null);
  assert.equal(evaluation.toDto().finalScore,null);
  assert.throws(()=>evaluation.approve('teacher'));
  assert.throws(()=>evaluation.publish());
  assert.equal(evaluation.status,'PENDING_REVIEW');
});

test('a technical failure preserves unknown grade and level instead of fabricating zero',()=>{
  const evaluation=FinalEvaluation.createFailedTechnical({...parameters,errorMessage:'Proveedor no disponible'});
  assert.equal(evaluation.aiSuggestedScore,null);assert.equal(evaluation.aiProposedLevel,null);assert.equal(evaluation.finalScore,null);
  assert.throws(()=>evaluation.approve('teacher'));
  evaluation.modify('teacher',0,0,'Evaluación manual con evidencia suficiente.');
  evaluation.publish();assert.equal(evaluation.finalScore,0);
});

test('manual zero and four decimal grades survive review and publication exactly',()=>{
  for(const score of [0,3.3333,4.8,5]) {
    const evaluation=manual();evaluation.modify('teacher',2,score,'Justificación académica de la nota.');
    evaluation.publish();evaluation.publish();assert.equal(evaluation.toDto().finalScore,score);assert.equal(evaluation.status,'PUBLISHED');
    assert.throws(()=>evaluation.modify('teacher',2,4.6,'Debe abrir una revisión explícita.'));
  }
});

test('manual grade rejects null, non-finite values, excess precision and invalid levels',()=>{
  for(const score of [null,undefined,NaN,Infinity,-1,5.1,3.33333,'4.8']) {
    const evaluation=manual();assert.throws(()=>evaluation.modify('teacher',2,score as number,'Motivo válido.'));
    assert.equal(evaluation.finalScore,null);
  }
  for(const level of [-1,4,1.5,NaN]) assert.throws(()=>manual().modify('teacher',level,4,'Motivo válido.'));
});

test('a genuine zero proposal with evidence confidence remains approvable',()=>{
  const evaluation=FinalEvaluation.createFromProposal({...parameters,evalMode:'Híbrida',aiProposedLevel:0,aiConfidence:90,aiSuggestedScore:0,aiRationale:'Agotó oportunidades.'});
  evaluation.approve('teacher');evaluation.publish();assert.equal(evaluation.finalScore,0);
});

test('the generic grade repository cannot bypass versioned official publication',async()=>{
  let connected=false;
  const repository=new PgGradeRepository({connect:async()=>{connected=true;throw new Error('Must not connect');}} as any);
  await assert.rejects(repository.saveGrade({id:'g',tenantId:'t',assignmentId:'a',studentId:'s',sectionId:'c',score:4.8,scale:'0.0 - 5.0',isPublished:true,publishedAt:1}),/revisión versionada/);
  assert.equal(connected,false);
});
