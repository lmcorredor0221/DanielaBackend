import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { MathEvaluatorEngine } from '../../../packages/domain/src/assessment/math-evaluator.ts';
import { createMathVerificationTraceRun } from '../src/application/math-verification.service.ts';

const corpusPath=path.resolve(process.cwd(),'test/fixtures/authoring/ciencias-basicas-corpus.md');
const corpus=readFileSync(corpusPath,'utf8').split(/\r?\n/)
  .filter(line=>/^\|\s*(?:ALG|PRE|TRI|DIF|INT|MUL|LIN|FIS)\d{2}\s*\|/.test(line))
  .map(line=>{
    const [id,_prompt,reference]=line.slice(1,-1).split('|').map(value=>value.trim());
    assert.ok(id&&reference,'Cada pregunta del blueprint debe conservar ID y referencia para la carga de rendimiento.');
    return {id,studentResponse:reference,spec:{kind:'EXPRESSION' as const,expectedExpression:reference}};
  });
assert.equal(corpus.length,80,'El benchmark debe usar todas las filas del blueprint vigente.');

function elapsedMs(start:bigint){return Number(process.hrtime.bigint()-start)/1e6}
function percentile(values:number[],fraction:number){
  const sorted=[...values].sort((a,b)=>a-b);
  return sorted[Math.min(sorted.length-1,Math.ceil(sorted.length*fraction)-1)];
}

test('detailed math trace instrumentation preserves decisions and stays within the 10 ms p95 budget on all 80 blueprint cases',()=>{
  for(let index=0;index<corpus.length*2;index++){
    const sample=corpus[index%corpus.length];
    MathEvaluatorEngine.verifyResponse(sample.studentResponse,sample.spec);
    const trace=createMathVerificationTraceRun({studentResponse:sample.studentResponse,tenantId:'bench-tenant',sessionId:'bench-session',
      itemId:sample.id,workshopId:'bench-workshop',versionNumber:1,attemptNumber:index+1,referenceInput:sample.spec});
    MathEvaluatorEngine.verifyResponse(sample.studentResponse,sample.spec,trace.collector('performance-benchmark'));
    trace.finish('SUCCESS');
  }
  const overhead=[];
  for(let index=0;index<320;index++){
    const sample=corpus[index%corpus.length];
    const plainStart=process.hrtime.bigint();
    const plain=MathEvaluatorEngine.verifyResponse(sample.studentResponse,sample.spec);
    const plainMs=elapsedMs(plainStart);
    const tracedStart=process.hrtime.bigint();
    const trace=createMathVerificationTraceRun({studentResponse:sample.studentResponse,tenantId:'bench-tenant',sessionId:'bench-session',
      itemId:sample.id,workshopId:'bench-workshop',versionNumber:1,attemptNumber:index+100,referenceInput:sample.spec});
    const traced=MathEvaluatorEngine.verifyResponse(sample.studentResponse,sample.spec,trace.collector('performance-benchmark'));
    trace.finish('SUCCESS');
    overhead.push(elapsedMs(tracedStart)-plainMs);
    assert.deepEqual(traced,plain,'La instrumentación no debe cambiar la decisión matemática.');
  }
  const p50=percentile(overhead,0.50),p95=percentile(overhead,0.95),max=Math.max(...overhead);
  console.log('[T-c3 math trace overhead] '+JSON.stringify({corpusSource:'CIENCIAS-BASICAS-80-PREGUNTAS.md',corpusItems:corpus.length,
    rounds:4,samples:overhead.length,p50Ms:Number(p50.toFixed(4)),p95Ms:Number(p95.toFixed(4)),
    maxMs:Number(max.toFixed(4)),correctnessLabelsUsed:false,llmCalls:0,dbCalls:0}));
  assert.ok(p95<=10,'El overhead p95 fue '+p95.toFixed(4)+' ms; el presupuesto es 10 ms.');
});
