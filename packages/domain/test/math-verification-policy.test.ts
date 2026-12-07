import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMathVerification } from '../src/assessment/math-verification-policy.ts';

test('explicit NONE dominates stale math reference and legacy inference', () => {
  const result = resolveMathVerification({
    policy: { version: 1, verificationMode: 'NONE', normalizationMode: 'RULES_ONLY' },
    spec: { kind: 'NUMERIC', expectedExpression: '4' }, expectedSolution: '4'
  });
  assert.equal(result.capability, 'DISABLED');
  assert.equal(result.verificationMode, 'NONE');
  assert.equal(result.spec, undefined);
  assert.equal(result.requiresReview, false);
});

test('legacy absence keeps implicit numeric references, while open text stays disabled', () => {
  const inferred = resolveMathVerification({ expectedSolution: '4' });
  assert.equal(inferred.capability, 'READY');
  assert.equal(inferred.source, 'LEGACY_INFERRED');
  assert.equal(inferred.spec?.expectedExpression, '4');
  const openText = resolveMathVerification({ expectedSolution: 'Explica el concepto con tus palabras.' });
  assert.equal(openText.capability, 'DISABLED');
  assert.equal(openText.source, 'LEGACY_NONE');
});

test('explicit deterministic policy infers a legacy-compatible reference or requests review', () => {
  const ready = resolveMathVerification({
    policy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' }, expectedSolution: '5/6'
  });
  assert.equal(ready.capability, 'READY');
  const missing = resolveMathVerification({
    policy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' }, expectedSolution: 'Explica el resultado.'
  });
  assert.equal(missing.capability, 'MISSING_REFERENCE');
  assert.equal(missing.requiresReview, true);
});

test('invalid and unsupported references are distinguished from learner correctness', () => {
  const policy = { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' } as const;
  const invalid = resolveMathVerification({ policy, spec: { kind: 'DERIVATIVE', expectedExpression: '2*x', sourceExpression: 'x^3' } });
  assert.equal(invalid.capability, 'INVALID_REFERENCE');
  assert.equal(invalid.requiresReview, true);
  const unsupported = resolveMathVerification({ policy, spec: { kind: 'EXPRESSION', expectedExpression: 'sqrt(2)' } });
  assert.equal(unsupported.capability, 'UNSUPPORTED_REFERENCE');
  assert.equal(unsupported.requiresReview, true);
});

test('CB01A marks an ordered pair encoded as scalar EXPRESSION invalid but keeps a decimal comma reference ready',()=>{
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'} as const;
  const ambiguous=resolveMathVerification({policy,spec:{kind:'EXPRESSION',expectedExpression:'(2,12)'}});
  assert.equal(ambiguous.capability,'INVALID_REFERENCE');
  assert.deepEqual(ambiguous.reasons,['MATH_REFERENCE_INVALID','MATH_SCALAR_REFERENCE_AMBIGUOUS_COLLECTION']);
  assert.equal(ambiguous.requiresReview,true);
  const scalar=resolveMathVerification({policy,spec:{kind:'NUMERIC',expectedExpression:'2,12'}});
  assert.equal(scalar.capability,'READY');
});

test('CB01B resolves the reciprocal derivative reference as READY after exact domain canonicalization',()=>{
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'} as const;
  const result=resolveMathVerification({policy,spec:{kind:'DERIVATIVE',sourceExpression:'1/x',expectedExpression:'-1/x^2'}});
  assert.equal(result.capability,'READY');
  assert.equal(result.requiresReview,false);
  assert.deepEqual(result.reasons,[]);
});

test('integral constant capability respects an independently required free constant', () => {
  const result = resolveMathVerification({
    policy: { version: 1, verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY' },
    spec: { kind: 'INTEGRAL', expectedExpression: 'x^2/2', sourceExpression: 'x', requireIntegrationConstant: true }
  });
  assert.equal(result.capability, 'READY');
});

test('new equation and quantity references resolve only when their deterministic reference is supported',()=>{
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'} as const;
  assert.equal(resolveMathVerification({policy,spec:{kind:'EQUATION',expectedExpression:'2*x+4=10'}}).capability,'READY');
  assert.equal(resolveMathVerification({policy,spec:{kind:'EQUATION',expectedExpression:'x^2=4'}}).capability,'UNSUPPORTED_REFERENCE');
  assert.equal(resolveMathVerification({policy,spec:{kind:'QUANTITY',expectedExpression:'1',unit:'m'}}).capability,'READY');
  assert.equal(resolveMathVerification({policy,spec:{kind:'QUANTITY',expectedExpression:'1',unit:'furlong'}}).capability,'INVALID_REFERENCE');
});

test('reference resolution emits the real engine events without changing its capability result',()=>{
  const events:any[]=[];
  const policy={version:1,verificationMode:'DETERMINISTIC',normalizationMode:'RULES_ONLY'} as const;
  const result=resolveMathVerification({policy,spec:{kind:'DERIVATIVE',expectedExpression:'2*x',sourceExpression:'x^3'},
    traceCollector:{record(event:any){events.push(event);}}});
  assert.equal(result.capability,'INVALID_REFERENCE');
  assert.ok(events.some(event=>event.stage==='reference'&&event.event==='REFERENCE_VALIDATION_STARTED'));
  assert.ok(events.some(event=>event.stage==='parse'&&event.event==='EXACT_RATIONAL_PARSE'&&event.data.role==='reference'));
  assert.ok(events.some(event=>event.stage==='comparison'&&event.event==='EXACT_RATIONAL'&&event.data.purpose==='DERIVATIVE_REFERENCE'));
  assert.ok(events.some(event=>event.stage==='reference'&&event.event==='REFERENCE_VALIDATION_FINISHED'&&event.data.capability==='INVALID_REFERENCE'));
});
