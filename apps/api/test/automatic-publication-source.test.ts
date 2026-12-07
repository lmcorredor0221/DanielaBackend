import test from 'node:test';
import assert from 'node:assert/strict';
import { decideAutomaticQuestionPublication } from '../src/application/evaluation/automatic-decision.ts';

const policy={schemaVersion:1,kind:'QUESTION_HELP_V1',helpFactorsBps:[10000,8000,6000,4000],scaleMax:5,decimals:4,rounding:'HALF_UP',
  allowAutomaticEvaluation:true,allowAutomaticPublication:true,minConfidence:80,
  delegation:{helpFactors:false,minFactorBps:1000,maxFactorBps:9000,minConfidence:false}};
const input=()=>({evalMode:'Automática',policySnapshot:{id:'institution-policy',revision:4,policy:structuredClone(policy)},complete:true,
  results:[{status:'CORRECT',verification:{status:'CORRECT',confidence:95}}],initiatedById:'student',executionSource:'WORKER' as const});

test('verified automatic publication records policy and actual execution source without a teacher attribution',()=>{
  const result=decideAutomaticQuestionPublication(input());
  assert.equal(result.eligible,true);assert.equal(result.publish,true);assert.equal(result.policyId,'institution-policy');
  assert.equal(result.policyRevision,4);assert.equal(result.executionSource,'WORKER');assert.equal(result.initiatedById,'student');
  assert.equal(result.decisionSource,'INSTITUTIONAL_POLICY');assert.deepEqual(result.reasons,[]);
  assert.equal('reviewedById' in result,false);
});

test('evaluation permission alone never authorizes automatic publication',()=>{
  const value=input();value.policySnapshot.policy.allowAutomaticPublication=false;
  const result=decideAutomaticQuestionPublication(value);
  assert.equal(result.eligible,true);assert.equal(result.publish,false);assert.deepEqual(result.reasons,['AUTOMATIC_PUBLICATION_DISABLED']);
  value.policySnapshot.policy.allowAutomaticEvaluation=false;
  assert.equal(decideAutomaticQuestionPublication(value).eligible,false);
});

test('manual and hybrid modes require a teacher even when institutional flags permit automation',()=>{
  for(const evalMode of ['Manual','Híbrida']) {
    const result=decideAutomaticQuestionPublication({...input(),evalMode});
    assert.equal(result.publish,false);assert.equal(result.eligible,false);assert.ok(result.reasons.includes('MODE_REQUIRES_TEACHER'));
  }
});

test('pending, contradictory, missing or low-confidence verifications prevent automatic grading',()=>{
  for(const delta of [
    {complete:false},{results:[]},{results:[{status:'REVIEW_REQUIRED',verification:{status:'REVIEW_REQUIRED',confidence:99}}]},
    {results:[{status:'CORRECT',verification:{status:'INCORRECT',confidence:95}}]},
    {results:[{status:'CORRECT',verification:{status:'CORRECT'}}]},
    {results:[{status:'CORRECT',verification:{status:'CORRECT',confidence:NaN}}]},
    {results:[{status:'CORRECT',verification:{status:'CORRECT',confidence:79}}]},
    {minConfidence:NaN},{minConfidence:96}
  ]) assert.equal(decideAutomaticQuestionPublication({...input(),...delta}).publish,false);
});

test('verified exhausted responses are eligible including the legitimate zero score outcome',()=>{
  const value={...input(),results:[{status:'INCORRECT_EXHAUSTED',verification:{status:'INCORRECT',confidence:100}}]};
  assert.equal(decideAutomaticQuestionPublication(value).publish,true);
});

test('institutional confidence cannot be weakened by an item or workshop threshold',()=>{
  const value={...input(),minConfidence:10,results:[{status:'CORRECT',verification:{status:'CORRECT',confidence:79}}]};
  const result=decideAutomaticQuestionPublication(value);assert.equal(result.minConfidence,80);assert.equal(result.publish,false);
});
