import test from 'node:test';
import assert from 'node:assert/strict';
import {
  initialHelpCycleState, requestHelpCycle, deliverHelpCycle, recordHelpCycleAnswer,
  permittedHelpCycleIntents, assertHelpCycleIntent, applyNeutralHelpCycleIntent,
  HelpCycleTransitionError, requestReviewAndContinue, mayRequestReviewAndContinue, requireHelpCycleReview
} from '../src/runtime/help-cycle.ts';

test('one initial response plus three delivered helps allows exactly four answer opportunities',()=>{
  let state=initialHelpCycleState();
  state=recordHelpCycleAnswer(state,'INCORRECT');
  assert.equal(state.status,'HELP_REQUESTED');
  assert.equal(state.cycleIndex,0);
  for(const cycle of [1,2,3] as const) {
    assert.throws(()=>recordHelpCycleAnswer(state,'CORRECT'),HelpCycleTransitionError);
    const before=state;
    state=deliverHelpCycle(state,cycle);
    assert.equal(before.cycleIndex,cycle-1);
    assert.equal(state.status,'AWAITING_ASSISTED_RESPONSE');
    assert.equal(state.cycleIndex,cycle);
    assert.throws(()=>deliverHelpCycle(state,cycle),HelpCycleTransitionError);
    state=recordHelpCycleAnswer(state,'INCORRECT');
    assert.equal(state.status,cycle===3?'INCORRECT_EXHAUSTED':'HELP_REQUESTED');
  }
  assert.deepEqual(permittedHelpCycleIntents(state),[]);
  assert.throws(()=>recordHelpCycleAnswer(state,'CORRECT'),HelpCycleTransitionError);
  assert.throws(()=>deliverHelpCycle(state,3),HelpCycleTransitionError);
});

test('a procedural help delivered in cycle one uses level three without exhausting the cycle budget',()=>{
  let state=requestHelpCycle(initialHelpCycleState());
  state=deliverHelpCycle(state,3);
  assert.equal(state.cycleIndex,1);
  assert.equal(state.highestDeliveredLevel,3);
  state=recordHelpCycleAnswer(state,'INCORRECT');
  assert.equal(state.status,'HELP_REQUESTED');
  state=deliverHelpCycle(state,1);
  assert.equal(state.cycleIndex,2);
  assert.equal(state.highestDeliveredLevel,3);
  state=recordHelpCycleAnswer(state,'CORRECT');
  assert.equal(state.status,'CORRECT');
  assert.equal(state.highestDeliveredLevel,3);
});

test('requesting initial help reserves without counting delivery; repeated pending request is a no-op',()=>{
  const initial=Object.freeze(initialHelpCycleState());
  const requested=requestHelpCycle(initial);
  assert.equal(initial.status,'AWAITING_INITIAL_RESPONSE');
  assert.equal(requested.status,'HELP_REQUESTED');
  assert.equal(requested.cycleIndex,0);
  assert.equal(requested.highestDeliveredLevel,0);
  assert.equal(requested.revision,initial.revision+1);
  assert.deepEqual(requestHelpCycle(requested),requested);
  assert.throws(()=>deliverHelpCycle(initial,1),HelpCycleTransitionError);
});

test('uncertain verified evidence becomes terminal review and does not pretend incorrect exhaustion',()=>{
  for(const state of [initialHelpCycleState(),deliverHelpCycle(requestHelpCycle(initialHelpCycleState()),2)]) {
    const reviewed=recordHelpCycleAnswer(state,'UNRESOLVED');
    assert.equal(reviewed.status,'REVIEW_REQUIRED');
    assert.equal(reviewed.cycleIndex,state.cycleIndex);
    assert.equal(reviewed.highestDeliveredLevel,state.highestDeliveredLevel);
    assert.throws(()=>requestHelpCycle(reviewed),HelpCycleTransitionError);
  }
});

test('neutral acknowledgement and statement clarification preserve state and revision',()=>{
  for(const state of [initialHelpCycleState(),requestHelpCycle(initialHelpCycleState()),
    deliverHelpCycle(requestHelpCycle(initialHelpCycleState()),1)]) {
    Object.freeze(state);
    for(const intent of ['ACKNOWLEDGE','CLARIFY_STATEMENT'] as const) {
      assertHelpCycleIntent(state,intent);
      assert.deepEqual(applyNeutralHelpCycleIntent(state,intent),state);
    }
  }
});

test('unresolved notation can enter teacher review without changing attempts or delivered help',()=>{
  const state=deliverHelpCycle(requestHelpCycle(initialHelpCycleState()),2);
  const reviewed=requireHelpCycleReview(state);
  assert.equal(reviewed.status,'REVIEW_REQUIRED');
  assert.equal(reviewed.cycleIndex,state.cycleIndex);
  assert.equal(reviewed.highestDeliveredLevel,state.highestDeliveredLevel);
  assert.equal(reviewed.revision,state.revision+1);
  assert.throws(()=>requireHelpCycleReview(reviewed),HelpCycleTransitionError);
});

test('intent permission is deterministic and rejects invalid or consumed opportunities',()=>{
  assert.deepEqual(permittedHelpCycleIntents(initialHelpCycleState()),['SUBMIT_ANSWER','REQUEST_HELP','CLARIFY_STATEMENT','ACKNOWLEDGE']);
  const requested=requestHelpCycle(initialHelpCycleState());
  assert.deepEqual(permittedHelpCycleIntents(requested),['REQUEST_HELP','CLARIFY_STATEMENT','ACKNOWLEDGE']);
  const assisted=deliverHelpCycle(requested,1);
  assert.deepEqual(permittedHelpCycleIntents(assisted),['SUBMIT_ANSWER','CLARIFY_STATEMENT','ACKNOWLEDGE']);
  assert.throws(()=>assertHelpCycleIntent(requested,'SUBMIT_ANSWER'),HelpCycleTransitionError);
  assert.throws(()=>assertHelpCycleIntent(assisted,'REQUEST_HELP'),HelpCycleTransitionError);
  assert.throws(()=>assertHelpCycleIntent(initialHelpCycleState(),'advance' as any),HelpCycleTransitionError);
  const terminal=recordHelpCycleAnswer(initialHelpCycleState(),'CORRECT');
  assert.throws(()=>applyNeutralHelpCycleIntent(terminal,'ACKNOWLEDGE'),HelpCycleTransitionError);
});

test('invalid persisted states or help levels are rejected before any transition',()=>{
  for(const patch of [{cycleIndex:-1},{cycleIndex:4},{cycleIndex:1,highestDeliveredLevel:0},
    {highestDeliveredLevel:1},{revision:0},{revision:1.5},{status:'HELP_REQUESTED',cycleIndex:3,highestDeliveredLevel:3}]) {
    assert.throws(()=>permittedHelpCycleIntents({...initialHelpCycleState(),...patch} as any));
  }
  for(const level of [0,4,1.5,NaN]) assert.throws(()=>deliverHelpCycle(requestHelpCycle(initialHelpCycleState()),level as any));
  assert.throws(()=>recordHelpCycleAnswer(initialHelpCycleState(),'TECHNICAL_FAILURE' as any));
});

test('after the configured help budget, a learner can explicitly continue to teacher review without fabricating an answer',()=>{
  let state=initialHelpCycleState();
  for(const level of [1,2,3] as const) {
    state=recordHelpCycleAnswer(state,'INCORRECT');
    state=deliverHelpCycle(requestHelpCycle(state),level);
  }
  state=recordHelpCycleAnswer(state,'PARTIAL',{allowRevision:true,attempt:6,maxAttempts:8});
  const context={attempts:6,maxAttempts:8,maxHelpDeliveries:3};
  assert.ok(mayRequestReviewAndContinue(state,context));
  assert.ok(permittedHelpCycleIntents(state,context).includes('REQUEST_REVIEW_AND_CONTINUE'));
  const closed=requestReviewAndContinue(state,context);
  assert.equal(closed.status,'REVIEW_REQUIRED');
  assert.equal(closed.cycleIndex,3);
  assert.equal(closed.highestDeliveredLevel,3);
  assert.equal(closed.revision,state.revision+1);
});

test('review continuation respects the help budget, remaining answers, and current state',()=>{
  const state={...initialHelpCycleState(),status:'AWAITING_REVISION' as const,revision:2};
  for(const context of [
    {attempts:1,maxAttempts:8,maxHelpDeliveries:1},
    {attempts:8,maxAttempts:8,maxHelpDeliveries:0}
  ]) assert.equal(mayRequestReviewAndContinue(state,context),false);
  assert.equal(mayRequestReviewAndContinue(state,{attempts:0,maxAttempts:8,maxHelpDeliveries:0}),false);
  assert.throws(()=>requestReviewAndContinue(state,{attempts:8,maxAttempts:8,maxHelpDeliveries:0}),HelpCycleTransitionError);
  const noHelp={...state,cycleIndex:0 as const};
  assert.ok(mayRequestReviewAndContinue(noHelp,{attempts:1,maxAttempts:8,maxHelpDeliveries:0}));
});

test('help limit continuation can be disabled without changing answer or help transitions',()=>{
  const state={...initialHelpCycleState(),status:'AWAITING_REVISION' as const,cycleIndex:3 as const,highestDeliveredLevel:3 as const,revision:5};
  assert.ok(!permittedHelpCycleIntents(state).includes('REQUEST_REVIEW_AND_CONTINUE'));
  assert.ok(permittedHelpCycleIntents(state).includes('SUBMIT_ANSWER'));
});
