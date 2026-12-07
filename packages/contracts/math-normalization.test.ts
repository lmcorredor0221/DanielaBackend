import assert from 'node:assert/strict';
import test from 'node:test';
import { MathVerificationPolicySchema, MathVerificationSpecSchema } from './src/math-normalization.ts';

test('math verification policy round-trips and rejects unknown fields', () => {
  const policy = { version: 1, verificationMode: 'NONE', normalizationMode: 'RULES_ONLY' } as const;
  assert.deepEqual(MathVerificationPolicySchema.parse(policy), policy);
  assert.equal(MathVerificationPolicySchema.safeParse({ ...policy, unexpected: true }).success, false);
  assert.equal(MathVerificationPolicySchema.safeParse({ ...policy, version: 2 }).success, false);
});

test('math verification references are strict and require derivative source', () => {
  const spec = { kind: 'NUMERIC', expectedExpression: '4' } as const;
  assert.deepEqual(MathVerificationSpecSchema.parse(spec), spec);
  assert.equal(MathVerificationSpecSchema.safeParse({ ...spec, privateOverride: '5' }).success, false);
  assert.equal(MathVerificationSpecSchema.safeParse({ kind: 'DERIVATIVE', expectedExpression: '3*x^2' }).success, false);
  assert.equal(MathVerificationSpecSchema.safeParse({ kind: 'NUMERIC', expectedExpression: ' ' }).success, false);
});

test('numeric acceptance is explicit, bounded, exclusive by precision kind, and NUMERIC-only',()=>{
  const valid={kind:'NUMERIC',expectedExpression:'1/3',numericAcceptance:{absoluteTolerance:0.001,significantDigits:3,roundingMode:'HALF_EVEN'}} as const;
  assert.deepEqual(MathVerificationSpecSchema.parse(valid),valid);
  assert.equal(MathVerificationSpecSchema.safeParse({...valid,numericAcceptance:{absoluteTolerance:-1}}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...valid,numericAcceptance:{decimalPlaces:2}}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...valid,numericAcceptance:{decimalPlaces:2,significantDigits:3,roundingMode:'HALF_UP'}}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...valid,numericAcceptance:{roundingMode:'HALF_UP'}}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({kind:'EXPRESSION',expectedExpression:'x',numericAcceptance:{absoluteTolerance:0.1}}).success,false);
});

test('equation and quantity references persist strict, kind-specific configuration',()=>{
  const equation={kind:'EQUATION',expectedExpression:'2*y+4=10',variable:'y',excludedValues:['1/2']} as const;
  assert.deepEqual(MathVerificationSpecSchema.parse(equation),equation);
  assert.equal(MathVerificationSpecSchema.safeParse({...equation,unit:'m'}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...equation,variable:'e'}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...equation,excludedValues:Array(33).fill('1')}).success,false);
  const quantity={kind:'QUANTITY',expectedExpression:'1',unit:'m'} as const;
  assert.deepEqual(MathVerificationSpecSchema.parse(quantity),quantity);
  assert.equal(MathVerificationSpecSchema.safeParse({kind:'QUANTITY',expectedExpression:'1'}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...quantity,variable:'x'}).success,false);
  assert.equal(MathVerificationSpecSchema.safeParse({...quantity,numericAcceptance:{absoluteTolerance:0.1}}).success,false);
});
