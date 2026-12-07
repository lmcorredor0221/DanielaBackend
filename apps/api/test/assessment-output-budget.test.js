import test from 'node:test';
import assert from 'node:assert/strict';
import {assessmentOutputTokenBudget,assessmentDispatchFailure,assessmentDecisionPolicy} from '../dist/application/workshop-item-assessment.js';

test('assessment output budget scales for long requirement lists and stays within 10k',()=>{
 assert.equal(assessmentOutputTokenBudget(2,0),3000);
 assert.equal(assessmentOutputTokenBudget(8,0),8400);
 assert.equal(assessmentOutputTokenBudget(12,12),10000);
 assert.equal(assessmentOutputTokenBudget(Number.NaN,Number.NaN),3000);
});

test('truncated provider output keeps a typed recovery code without exposing provider data',()=>{
 const raw=Object.assign(new Error('private provider detail'),{code:'AI_OUTPUT_TRUNCATED',partialOutput:'partial private JSON'});
 const error=assessmentDispatchFailure(raw);
 assert.equal(error.code,'AI_OUTPUT_TRUNCATED');
 assert.equal(error.status,503);
 assert.match(error.message,/Conservamos tu respuesta/);
 assert.match(error.message,/no consumiste un intento ni ayudas/);
 assert.doesNotMatch(error.message,/private|JSON|partial/i);
});

test('transport errors remain generic and do not claim provider usage is known',()=>{
 const error=assessmentDispatchFailure(Object.assign(new Error('socket detail'),{code:'SERVER'}));
 assert.equal(error.code,'AI_UNAVAILABLE');
 assert.equal(error.status,503);
 assert.doesNotMatch(error.message,/socket|UNKNOWN|USD|tokens/i);
});

test('quantitative progress guidance is general and distinguishes result from process',()=>{
 assert.match(assessmentDecisionPolicy,/el valor, el procedimiento/);
 assert.match(assessmentDecisionPolicy,/unidad correcta por sí sola no demuestra progreso/);
 assert.match(assessmentDecisionPolicy,/procedimiento válido/);
 assert.match(assessmentDecisionPolicy,/métodos matemáticamente equivalentes/);
 assert.match(assessmentDecisionPolicy,/item\.methodPolicy\.allowedMethods/);
 assert.match(assessmentDecisionPolicy,/examples.*ilustrativos, nunca obligatorios/);
 assert.match(assessmentDecisionPolicy,/error conceptual/);
 assert.match(assessmentDecisionPolicy,/No inventes pasos omitidos/);
 assert.doesNotMatch(assessmentDecisionPolicy,/trigonometr|Precálculo|Q[0-9]|π\/3/iu);
});
