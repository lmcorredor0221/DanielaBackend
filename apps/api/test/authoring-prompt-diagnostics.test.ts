import test from 'node:test';
import assert from 'node:assert/strict';
import {estimateAuthoringPrompt,AUTHORING_PROMPT_ESTIMATE_METHOD} from '../src/application/authoring/execution-budget.ts';
import {projectAuthoringOperation} from '../src/application/authoring/operation-diagnostics.ts';
import {sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.ts';

const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId:'tenant',draftId:'draft',operationId:'operation',baseRevision:2,requestHash:'request'};

test('estima tokens por caracteres con límites inclusivos y sin conservar el prompt',()=>{
  const exact=estimateAuthoringPrompt({stage:'COHERENCE_REVIEW',unit:'phase_1_item_1',systemPrompt:'s'.repeat(3),userPrompt:'u'.repeat(197),
    outputTokenLimit:40,inputTokenLimit:100});
  assert.equal(exact.promptCharacters,200);
  assert.equal(exact.estimatedInputTokens,100);
  assert.equal(exact.exceedsInputLimit,false);
  assert.equal(exact.estimatedRequestTokens,140);
  assert.equal(exact.method,AUTHORING_PROMPT_ESTIMATE_METHOD);
  assert.equal(Object.hasOwn(exact,'systemPrompt'),false);
  assert.equal(JSON.stringify(exact).includes('ssss'),false);
});

test('marca como excedido solo el prompt que supera el techo local y resume campos JSON sin sus valores',()=>{
  const rawValue='contenido privado del fixture';
  const userPrompt=JSON.stringify({content:rawValue,citationRules:{validSources:[rawValue]},context:{subjectName:'Cálculo'}});
  const metric=estimateAuthoringPrompt({stage:'COHERENCE_REVIEW',unit:'item_1',systemPrompt:'s',userPrompt,outputTokenLimit:10,inputTokenLimit:4});
  assert.equal(metric.exceedsInputLimit,true);
  assert.equal(metric.userPromptFields[0]?.name,'citationRules');
  assert.ok(metric.userPromptFields.every(field=>!JSON.stringify(field).includes(rawValue)));
  assert.equal(JSON.stringify(metric).includes(rawValue),false);
  assert.match(metric.promptHash,/^[a-f0-9]{64}$/);
});

test('P12-06a-03: separa secciones semánticas y deja explícito que el límite es local',()=>{
  const secret='no debe quedar almacenado';
  const metric=estimateAuthoringPrompt({stage:'COHERENCE_REVIEW',unit:'unit_hash',unitGroup:'ITEM',systemPrompt:'s',
    userPrompt:JSON.stringify({content:'x'.repeat(800),citationRules:{validSources:Array(20).fill(secret),rejectedReview:{issues:Array(8).fill(secret)}}}),
    outputTokenLimit:2000,inputTokenLimit:20000,inputLimitBasis:'LOCAL_OUTPUT_MULTIPLIER',inputLimitMultiplier:10,providerContextLimitKnown:false});
  assert.equal(metric.unit,'unit_hash');assert.equal(metric.unitGroup,'ITEM');
  assert.equal(metric.inputLimitBasis,'LOCAL_OUTPUT_MULTIPLIER');assert.equal(metric.inputLimitMultiplier,10);
  assert.equal(metric.providerContextLimitKnown,false);
  assert.ok(metric.userPromptSections.some(field=>field.name==='citationRules.rejectedReview'));
  assert.ok(metric.userPromptSections.some(field=>field.name==='citationRules.validSources'));
  assert.ok(metric.userPromptSections.every(field=>!JSON.stringify(field).includes(secret)));
  assert.equal(JSON.stringify(metric).includes(secret),false);
});

test('proyecta traza firmada de contexto y oculta una traza alterada',()=>{
  const metric=estimateAuthoringPrompt({stage:'QUESTION_ITEM',unit:'phase_2_item_1',systemPrompt:'system',userPrompt:JSON.stringify({content:'secret'}),
    unitGroup:'ITEM',outputTokenLimit:100,inputTokenLimit:10,inputLimitBasis:'LOCAL_OUTPUT_MULTIPLIER',inputLimitMultiplier:10,providerContextLimitKnown:false});
  const entry={...metric,capturedAt:123,provider:'mock',model:'fixture',runtimeConfigVersion:4,
    operationBudget:{tokensUsed:80,tokensLimit:500,tokensRemaining:420,callsUsed:2,callsLimit:10,callsRemaining:8}};
  const signed=sealReviewUnitCheckpoint({...binding,kind:'AUTHORING_PROMPT_DIAGNOSTICS',version:1,entries:[entry]});
  const operation={id:binding.operationId,tenantId:binding.tenantId,draftId:binding.draftId,baseRevision:binding.baseRevision,requestHash:binding.requestHash,
    status:'FAILED',stage:'QUESTION_ITEM',progress:{errorCode:'AUTHORING_PROMPT_CONTEXT_EXCEEDED',resumeAvailable:true}};
  const projected=projectAuthoringOperation(operation as any,{authoringPromptDiagnostics:signed});
  assert.equal(projected.progress.promptDiagnostics.latest.stage,'QUESTION_ITEM');
  assert.equal(projected.progress.promptDiagnostics.latest.unitGroup,'ITEM');
  assert.equal(projected.progress.promptDiagnostics.latest.inputLimitBasis,'LOCAL_OUTPUT_MULTIPLIER');
  assert.equal(projected.progress.promptDiagnostics.latest.providerContextLimitKnown,false);
  assert.equal(projected.progress.promptDiagnostics.latest.operationBudget.tokensUsed,80);
  assert.equal(projected.progress.resumeAvailable,false);
  assert.equal(JSON.stringify(projected).includes('secret'),false);
  const tampered=structuredClone(signed);tampered.entries[0].userCharacters+=1;
  assert.equal(projectAuthoringOperation(operation as any,{authoringPromptDiagnostics:tampered}).progress.promptDiagnostics,undefined);
});
