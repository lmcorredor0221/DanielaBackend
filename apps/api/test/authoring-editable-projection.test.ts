import test from 'node:test';
import assert from 'node:assert/strict';
import {sameEditableDraftContent} from '../src/application/authoring/draft-service.js';
import {normalizeDraftContent} from '@plataforma/domain';

const fixture=()=>({title:'Taller de prueba',subjectId:'subject-a',config:{schemaVersion:2,creationMode:'AI',objective:'Identificar señales',
  phases:[{name:'Observar',items:[{id:'q1',question:'¿Qué observas?'}]}]},publication:{targetSectionIds:['section-a'],recipientStudentIds:[],
  dueDate:1796601600000,weight:20,isGraded:true,evalMode:'Automática'}});

test('server snapshots added at preparation do not turn an unchanged editor save into an edit',()=>{
  const editable=normalizeDraftContent(fixture());
  const persisted={...editable,config:{...editable.config,pedagogicalReview:{status:'PASS',contentHash:'a'.repeat(64),serverReceipt:{signature:'signed'}},assessmentPolicySnapshot:{policy:{version:1}},contextSnapshot:{schemaVersion:1,subject:{id:'subject-a'}}}};
  assert.equal(sameEditableDraftContent(editable,persisted),true);
});

test('pedagogical and publication edits remain visible to the persistence comparison',()=>{
  const editable=normalizeDraftContent(fixture());
  const persisted={...editable,config:{...editable.config,assessmentPolicySnapshot:{policy:{version:1}},contextSnapshot:{schemaVersion:1}}};
  const changedQuestion=structuredClone(editable);changedQuestion.config.phases[0].items[0].question='¿Qué causa reconoces?';
  const changedDueDate=structuredClone(editable);changedDueDate.publication.dueDate++;
  assert.equal(sameEditableDraftContent(changedQuestion,persisted),false);
  assert.equal(sameEditableDraftContent(changedDueDate,persisted),false);
});
