import test from 'node:test';
import assert from 'node:assert/strict';
import { initialHelpCycleState, recordHelpCycleAnswer, permittedHelpCycleIntents, requestHelpCycle, deliverHelpCycle } from '../src/runtime/help-cycle.ts';
test('partial answers can be completed without another help, including after help three',()=>{
  let state=initialHelpCycleState();
  state=recordHelpCycleAnswer(state,'PARTIAL',{allowRevision:true,attempt:1,maxAttempts:8});
  assert.equal(state.status,'AWAITING_REVISION');
  assert.ok(permittedHelpCycleIntents(state).includes('SUBMIT_ANSWER'));
  assert.equal(state.cycleIndex,0);
  for(let level=1;level<=3;level++) {
    state=deliverHelpCycle(requestHelpCycle(state),level as 1|2|3);
    state=recordHelpCycleAnswer(state,'PARTIAL',{allowRevision:true,attempt:level+1,maxAttempts:8});
  }
  assert.ok(permittedHelpCycleIntents(state).includes('SUBMIT_ANSWER'));
  assert.ok(!permittedHelpCycleIntents(state).includes('REQUEST_HELP'));
  state=recordHelpCycleAnswer(state,'CORRECT',{allowRevision:true,attempt:5,maxAttempts:8});
  assert.equal(state.status,'CORRECT');assert.equal(state.cycleIndex,3);
});
test('attempt limit escalates unresolved partial work without charging unused help',()=>{
  const state=recordHelpCycleAnswer(initialHelpCycleState(),'PARTIAL',{allowRevision:true,attempt:8,maxAttempts:8});
  assert.equal(state.status,'REVIEW_REQUIRED');assert.equal(state.cycleIndex,0);
});
