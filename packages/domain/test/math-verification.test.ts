import assert from 'node:assert/strict';
import test from 'node:test';
import { MathEvaluatorEngine as MathEngine, SafeExpressionEvaluator } from '../src/assessment/math-evaluator.ts';

test('legacy mathematical references are inferred identically for tutor and evaluator', () => {
  assert.deepEqual(MathEngine.inferVerificationSpec('5/6'), { kind: 'NUMERIC', expectedExpression: '5/6' });
  assert.deepEqual(MathEngine.inferVerificationSpec('2*x'), { kind: 'EXPRESSION', expectedExpression: '2*x' });
  assert.deepEqual(MathEngine.inferVerificationSpec('x^2/2 + C'), { kind: 'INTEGRAL', expectedExpression: 'x^2/2 + C' });
  assert.equal(MathEngine.inferVerificationSpec('Respuesta analítica fundamentada'), undefined);
  assert.equal(MathEngine.inferVerificationSpec(''), undefined);
  const spec = MathEngine.inferVerificationSpec('4');
  assert.equal(MathEngine.verifyResponse('2+2=5', spec!).status, 'INCONSISTENT');
});

test('power binds before unary minus, including negative exponents', () => {
  assert.equal(MathEngine.evaluateNumeric('-2^2'), -4);
  assert.equal(MathEngine.evaluateNumeric('(-2)^2'), 4);
  assert.equal(MathEngine.evaluateNumeric('2^-2'), 0.25);
  assert.equal(MathEngine.evaluateNumeric('-2^-2'), -0.25);
  assert.equal(MathEngine.evaluateNumeric('2^3^2'), 512);
});

test('parser rejects skipped tokens and malformed expressions', () => {
  for (const text of ['2$+2', '2;2', '2+2!', '2 2', 'sin()', '2/**2']) {
    assert.equal(SafeExpressionEvaluator.evaluate(text), null, text);
  }
  assert.equal(MathEngine.verifyResponse('2 2', { kind: 'NUMERIC', expectedExpression: '22' }).status, 'UNVERIFIABLE');
});

test('algebraic identity is proved rather than accepted at five fixed points', () => {
  assert.equal(MathEngine.areAlgebraicallyEquivalent('2*(x+3)', '2*x+6'), true);
  assert.equal(MathEngine.areAlgebraicallyEquivalent('x', 'x+(x-1.3)*(x-2.1)*(x-3.4)*(x-4.2)*(x-5.5)'), false);
  assert.equal(MathEngine.verifyResponse('x+(x-1.3)*(x-2.1)*(x-3.4)*(x-4.2)*(x-5.5)', {
    kind: 'EXPRESSION', expectedExpression: 'x'
  }).status, 'INCONSISTENT');
});

test('rational identities retain domain exclusions', () => {
  assert.equal(MathEngine.verifyResponse('(x+1)/(x-2)', {
    kind: 'EXPRESSION', expectedExpression: '(2*x+2)/(2*x-4)'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('(x^2-1)/(x-1)', {
    kind: 'EXPRESSION', expectedExpression: 'x+1'
  }).status, 'UNVERIFIABLE');
});

test('math trace captures normalization, exact parse, domain comparison and terminal without changing verdict',()=>{
  const spec={kind:'EXPRESSION' as const,expectedExpression:'(2*x+2)/(2*x-4)'};
  const events:any[]=[];
  const plain=MathEngine.verifyResponse('(x+1)/(x-2)',spec);
  const traced=MathEngine.verifyResponse('(x+1)/(x-2)',spec,{record:event=>events.push(event)});
  assert.deepEqual(traced,plain,'opt-in observation leaves academic output byte-for-byte equivalent');
  assert.ok(events.some(event=>event.stage==='normalization'&&event.event==='EXPRESSION_NORMALIZED'));
  assert.ok(events.some(event=>event.stage==='parse'&&event.event==='EXACT_RATIONAL_PARSE'&&event.data?.parsed===true));
  const comparison=events.find(event=>event.stage==='comparison'&&event.event==='EXACT_RATIONAL');
  assert.ok(comparison?.data?.crossProductDifference);
  assert.equal(comparison?.data?.domainEqual,true);
  assert.equal(events.at(-1)?.event,'TERMINAL');
  assert.equal(events.at(-1)?.data?.status,'VERIFIED');
});

test('math trace records actual parse failure reason and inconsistent comparison',()=>{
  const events:any[]=[];
  const invalid=MathEngine.verifyResponse('2$+2',{kind:'NUMERIC',expectedExpression:'4'},{record:event=>events.push(event)});
  assert.equal(invalid.status,'UNVERIFIABLE');
  assert.equal(events.find(event=>event.event==='EXACT_RATIONAL_PARSE'&&event.data?.role==='student')?.data?.parseError,'UNSUPPORTED_SYMBOLS');
  const inconsistentEvents:any[]=[];
  const inconsistent=MathEngine.verifyResponse('3',{kind:'NUMERIC',expectedExpression:'4'},{record:event=>inconsistentEvents.push(event)});
  assert.equal(inconsistent.status,'INCONSISTENT');
  assert.equal(inconsistentEvents.find(event=>event.stage==='comparison')?.data?.algebraicallyEqual,false);
});

test('CB-F01 rejects a scalar-to-vector reference and CB-F02 reciprocal derivative verifies',()=>{
  const commaEvents:any[]=[];
  const comma=MathEngine.verifyResponse('2.12',{kind:'EXPRESSION',expectedExpression:'(2,12)'},{record:event=>commaEvents.push(event)});
  assert.equal(comma.status,'UNVERIFIABLE','CB-F01 reference remains ambiguous under a scalar contract.');
  assert.ok(commaEvents.some(event=>event.event==='SCALAR_COLLECTION_REFERENCE_REJECTED'));
  assert.equal(commaEvents.at(-1)?.data?.status,'UNVERIFIABLE');

  const derivativeEvents:any[]=[];
  const derivative=MathEngine.verifyResponse('-1/x^2',{kind:'DERIVATIVE',sourceExpression:'1/x',expectedExpression:'-1/x^2'},
    {record:event=>derivativeEvents.push(event)});
  assert.equal(derivative.status,'VERIFIED','The historical expected result is retained; only the domain comparison is corrected.');
  assert.deepEqual(derivative.reasons,[]);
  const sourceComparison=derivativeEvents.find(event=>event.event==='EXACT_RATIONAL'&&event.data?.purpose==='DERIVATIVE_REFERENCE');
  assert.equal(sourceComparison?.data?.algebraicallyEqual,true);
  assert.equal(sourceComparison?.data?.domainEqual,true);
  assert.equal(sourceComparison?.data?.leftDomainCanonical,'0/1,1/1');
  assert.equal(sourceComparison?.data?.rightDomainCanonical,'0/1,1/1');
  assert.equal(derivativeEvents.at(-1)?.data?.status,'VERIFIED');
});

test('CB01A rejects tuple-like references and answers while retaining scalar decimal commas',()=>{
  const vectorAsScalar={kind:'EXPRESSION' as const,expectedExpression:'(2,12)'};
  assert.equal(MathEngine.verifyResponse('2.12',vectorAsScalar).status,'UNVERIFIABLE');
  for(const response of ['(2,12)','(2, 12)','( 2 , 12 )'])
    assert.equal(MathEngine.verifyResponse(response,{kind:'EXPRESSION',expectedExpression:'2.12'}).status,'UNVERIFIABLE',response);
  assert.equal(MathEngine.verifyResponse('2,12',{kind:'NUMERIC',expectedExpression:'2.12'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('(2.12)',{kind:'EXPRESSION',expectedExpression:'2.12'}).status,'VERIFIED');
});

test('CB01B accepts reciprocal derivatives when exclusion multiplicity changes but the domain does not',()=>{
  const reciprocalEvents:any[]=[];
  const reciprocal=MathEngine.verifyResponse('-1/x^2',{
    kind:'DERIVATIVE',sourceExpression:'1/x',expectedExpression:'-1/x^2'
  },{record:event=>reciprocalEvents.push(event)});
  assert.equal(reciprocal.status,'VERIFIED');
  const reciprocalComparison=reciprocalEvents.find(event=>event.event==='EXACT_RATIONAL'&&event.data?.purpose==='DERIVATIVE_REFERENCE');
  assert.equal(reciprocalComparison?.data?.domainEqual,true);

  assert.equal(MathEngine.verifyResponse('-1/(x-1)^2',{
    kind:'DERIVATIVE',sourceExpression:'1/(x-1)',expectedExpression:'-1/(x-1)^2'
  }).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('-2/(x-1)^3',{
    kind:'DERIVATIVE',sourceExpression:'1/(x-1)^2',expectedExpression:'-2/(x-1)^3'
  }).status,'VERIFIED');
});

test('CB01B keeps a removable domain hole when comparing a derivative reference',()=>{
  const events:any[]=[];
  const result=MathEngine.verifyResponse('1',{
    kind:'DERIVATIVE',sourceExpression:'(x^2-1)/(x-1)',expectedExpression:'1'
  },{record:event=>events.push(event)});
  assert.equal(result.status,'UNVERIFIABLE');
  assert.deepEqual(result.reasons,['MATH_DERIVATIVE_REFERENCE_INVALID']);
  const comparison=events.find(event=>event.event==='EXACT_RATIONAL'&&event.data?.purpose==='DERIVATIVE_REFERENCE');
  assert.equal(comparison?.data?.algebraicallyEqual,true);
  assert.equal(comparison?.data?.domainEqual,false);
});

test('recognized mathematical statements in prose are checked, unsupported prose is not passed', () => {
  assert.equal(MathEngine.verifyResponse('El resultado es 2+2=4.', {
    kind: 'NUMERIC', expectedExpression: '4'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('El resultado es 2+2=5.', {
    kind: 'NUMERIC', expectedExpression: '4'
  }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('Sumé 1/2 y 1/3 hallando el MCM que es 6, dando 3/6 + 2/6 = 5/6', {
    kind: 'NUMERIC', expectedExpression: '5/6'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('2+2=5; resultado: 4', {
    kind: 'NUMERIC', expectedExpression: '4'
  }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('2+2=4; resultado: 4', {
    kind: 'NUMERIC', expectedExpression: '4'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('Confía en mí, mi demostración es correcta.', {
    kind: 'EXPRESSION', expectedExpression: 'x+1'
  }).status, 'UNVERIFIABLE');
});

test('integral constant and polynomial primitive are verified without skipping +C', () => {
  assert.equal(MathEngine.verifyResponse('x^2/2 + C', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2 + C', sourceExpression: 'x'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('x^2/2', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2 + C'
  }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('x^2 + C', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2 + C', sourceExpression: 'x'
  }).status, 'INCONSISTENT');
  for (const cancelled of ['x^2/2+C-C', 'x^2/2+0*C', 'x^2/2+C-C+C-C']) {
    assert.equal(MathEngine.verifyResponse(cancelled, {
      kind: 'INTEGRAL', expectedExpression: '0.5*x^2+C', requireIntegrationConstant: true
    }).status, 'INCONSISTENT', cancelled);
    assert.equal(MathEngine.hasFreeIntegrationConstant(cancelled), false, cancelled);
  }
  for (const free of ['x^2/2+C', 'x^2/2+2*C', 'x^2/2+1/2*C', 'x^2/2+constante']) {
    assert.equal(MathEngine.hasFreeIntegrationConstant(free), true, free);
    assert.equal(MathEngine.verifyResponse(free, {
      kind: 'INTEGRAL', expectedExpression: '0.5*x^2+C', requireIntegrationConstant: true
    }).status, 'VERIFIED', free);
  }
  for (const notFree of ['x^2/2+C*x', 'x^2/2+C^2', 'x^2/2+(C-C)']) {
    assert.equal(MathEngine.hasFreeIntegrationConstant(notFree), false, notFree);
  }
  assert.equal(MathEngine.verifyResponse('x^2/2+C*x', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2+C', requireIntegrationConstant: true
  }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('x^2/2+C', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2+C-C', requireIntegrationConstant: true
  }).reasons[0], 'MATH_INTEGRAL_REFERENCE_INVALID');
  assert.equal(MathEngine.verifyResponse('x^2/2+C', {
    kind: 'INTEGRAL', expectedExpression: '0.5*x^2', requireIntegrationConstant: true
  }).status, 'VERIFIED');
});

test('derivative verification uses the function specified by the teacher', () => {
  assert.equal(MathEngine.verifyResponse('3*x^2', {
    kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2'
  }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('2*x', {
    kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '3*x^2'
  }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('2*x', {
    kind: 'DERIVATIVE', sourceExpression: 'x^3', expectedExpression: '2*x'
  }).status, 'UNVERIFIABLE');
});

test('unsupported symbolic functions and excessive expressions require review', () => {
  assert.equal(MathEngine.verifyResponse('sin(x)^2+cos(x)^2', {
    kind: 'EXPRESSION', expectedExpression: '1'
  }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('x^1000000', {
    kind: 'EXPRESSION', expectedExpression: 'x^1000000'
  }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('x', {
    kind: 'EXPRESSION', expectedExpression: 'x+C'
  }).status, 'UNVERIFIABLE');
});

test('NM06A verifies scientific notation and exact rational square roots without an LLM', () => {
  assert.equal(MathEngine.verifyResponse('1e3=1000', { kind: 'NUMERIC', expectedExpression: '1000' }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('2.5E-3', { kind: 'NUMERIC', expectedExpression: '0.0025' }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('sqrt(4)', { kind: 'NUMERIC', expectedExpression: '2' }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('sqrt(16/9)', { kind: 'NUMERIC', expectedExpression: '4/3' }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('sqrt(-1)', { kind: 'NUMERIC', expectedExpression: '2' }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('sqrt(-1)', { kind: 'NUMERIC', expectedExpression: '2', numericAcceptance: { absoluteTolerance: 10 } }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('1e1001', { kind: 'NUMERIC', expectedExpression: '1' }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('sqrt(2)', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)' }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('sqrt(2)', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { absoluteTolerance: 0 } }).status, 'UNVERIFIABLE');
});

test('NM06A keeps numeric comparison exact unless the teacher configures acceptance', () => {
  const exact = { kind: 'NUMERIC' as const, expectedExpression: '1/3' };
  assert.equal(MathEngine.verifyResponse('0.333', exact).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('0.333', { ...exact, numericAcceptance: { absoluteTolerance: 0.001 } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('100.1', { kind: 'NUMERIC', expectedExpression: '100', numericAcceptance: { absoluteTolerance: 0.1 } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('100.1001', { kind: 'NUMERIC', expectedExpression: '100', numericAcceptance: { absoluteTolerance: 0.1 } }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('100.5', { kind: 'NUMERIC', expectedExpression: '100', numericAcceptance: { relativeTolerance: 0.01 } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('0.0009', { kind: 'NUMERIC', expectedExpression: '0', numericAcceptance: { absoluteTolerance: 0.001 } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('0.00001', { kind: 'NUMERIC', expectedExpression: '0', numericAcceptance: { relativeTolerance: 0.01 } }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('-2.001', { kind: 'NUMERIC', expectedExpression: '-2', numericAcceptance: { absoluteTolerance: 0.001 } }).status, 'VERIFIED');
});

test('NM06A applies only explicit final-answer rounding and supports irrational roots under that contract', () => {
  assert.equal(MathEngine.verifyResponse('0.334', { kind: 'NUMERIC', expectedExpression: '1/3', numericAcceptance: { decimalPlaces: 2, roundingMode: 'HALF_UP' } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('0.335', { kind: 'NUMERIC', expectedExpression: '1/3', numericAcceptance: { decimalPlaces: 2, roundingMode: 'HALF_UP' } }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('1.4142', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { absoluteTolerance: 0.00002 } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('1.4142135623730951', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { absoluteTolerance: 1e-17 } }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('sqrt(2)', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { decimalPlaces: 3, roundingMode: 'HALF_UP' } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('sqrt(2)', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { decimalPlaces: 15, roundingMode: 'HALF_UP' } }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('sqrt(2)=1.4142', { kind: 'NUMERIC', expectedExpression: 'sqrt(2)', numericAcceptance: { absoluteTolerance: 0.001 } }).status, 'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('0.333=1/3', { kind: 'NUMERIC', expectedExpression: '1/3', numericAcceptance: { absoluteTolerance: 0.001 } }).status, 'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('2.5', { kind: 'NUMERIC', expectedExpression: '2.5', numericAcceptance: { decimalPlaces: 0, roundingMode: 'HALF_EVEN' } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('999.4', { kind: 'NUMERIC', expectedExpression: '999', numericAcceptance: { significantDigits: 3, roundingMode: 'HALF_UP' } }).status, 'VERIFIED');
  assert.equal(MathEngine.verifyResponse('-1.239', { kind: 'NUMERIC', expectedExpression: '-1.23', numericAcceptance: { decimalPlaces: 2, roundingMode: 'TOWARD_ZERO' } }).status, 'VERIFIED');
});

test('NM06B compares one-variable linear equation solution sets across every written step',()=>{
  const spec={kind:'EQUATION' as const,expectedExpression:'2*x+4=10'};
  assert.equal(MathEngine.verifyResponse('2*x+4=10 → 2*x=6 → x=3',spec).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('2*x+4=10 → 2*x=8 → x=4',spec).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('2*x+4=10 → x=3 → 1=0',spec).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('2*y+4=10 → y=3',{...spec,expectedExpression:'2*y+4=10',variable:'y'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('x=0 → 0*x=0',{...spec,expectedExpression:'x=0'}).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('x^2=4',{...spec,expectedExpression:'x^2=4'}).status,'UNVERIFIABLE');
  assert.equal(MathEngine.verifyResponse('x/(x-1)=x/(x-1) → 0=0',{
    kind:'EQUATION',expectedExpression:'x/(x-1)=x/(x-1)',variable:'x'
  }).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('y=1/2',{kind:'EQUATION',expectedExpression:'y=1/2',variable:'y',excludedValues:['1/2']}).status,'VERIFIED');
});

test('NM06B separates quantity magnitude and unit, applies exact conversions, and rejects ambiguity',()=>{
  assert.equal(MathEngine.verifyResponse('100 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('1 m',{kind:'QUANTITY',expectedExpression:'100',unit:'cm'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('1000 g',{kind:'QUANTITY',expectedExpression:'1',unit:'kg'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('5 m/s',{kind:'QUANTITY',expectedExpression:'18',unit:'km/h'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('5 m/s^2',{kind:'QUANTITY',expectedExpression:'5',unit:'m/s^2'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('5 s',{kind:'QUANTITY',expectedExpression:'5',unit:'m'}).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('101 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('100',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).reasons[0],'MATH_QUANTITY_UNIT_REQUIRED');
  assert.equal(MathEngine.verifyResponse('100cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).reasons[0],'MATH_QUANTITY_SEPARATOR_REQUIRED');
  assert.equal(MathEngine.verifyResponse('1 M',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).reasons[0],'MATH_QUANTITY_UNIT_UNSUPPORTED');
  assert.equal(MathEngine.verifyResponse('100 cm = 1 m',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
});

test('NM06C preserves decimal digits while still removing numbered-list markers',()=>{
  const spec={kind:'QUANTITY' as const,expectedExpression:'1',unit:'m'};
  assert.equal(MathEngine.verifyResponse('2.01 m',spec).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('1.01 m',spec).status,'INCONSISTENT');
  assert.equal(MathEngine.verifyResponse('100.00 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('100 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('1. 100 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
  assert.equal(MathEngine.verifyResponse('1) 100 cm',{kind:'QUANTITY',expectedExpression:'1',unit:'m'}).status,'VERIFIED');
});
