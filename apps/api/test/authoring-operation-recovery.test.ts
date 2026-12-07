import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {canonicalAuthoringJson} from '@plataforma/domain';
import {authoringReviewBlocksProgress,projectAuthoringOperation} from '../src/application/authoring/operation-diagnostics.js';
import {sealReviewUnitCheckpoint,AUTHORING_REVIEW_UNIT_PIPELINE_VERSION} from '../src/application/authoring/review-quality.service.js';
import {authoringBudgetHash} from '../src/application/authoring/execution-budget.js';
import {applyManualQuestionRegeneration,manualQuestionRegenerationCheckpointKeys} from '../src/application/authoring/manual-artifact-regeneration.js';

const op:any={id:'operation',tenantId:'tenant',draftId:'draft',requestHash:'request',baseRevision:3,status:'FAILED',stage:'DESIGN_REVIEW',progress:{errorCode:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'}};
const binding={pipelineVersion:AUTHORING_REVIEW_UNIT_PIPELINE_VERSION,tenantId:'tenant',draftId:'draft',operationId:'operation',baseRevision:3,requestHash:'request'};
const design={phasePlan:[{name:'Fase',activities:[{activityId:'a1',purpose:'Clasificar',preparation:{support:'Regla general'}}]}]};
function checkpoints(){return {designRecovery:sealReviewUnitCheckpoint({...binding,value:design,sourceHash:authoringBudgetHash(design),state:'PATCH_ACCEPTED'}),
 executionBudget:sealReviewUnitCheckpoint({...binding,budget:{version:1,limits:{calls:20,tokens:1000,costUsd:1,repairsPerUnit:2,repairsGlobal:4,formatPerUnit:1,reportsPerUnit:3,assessmentPerUnit:1},entries:[
 {key:'first',group:'DESIGN',kind:'REPAIR',state:'SETTLED',tokens:60,costUsd:.01,usage:{inputTokens:10,outputTokens:5,estimatedCostUsd:.001}}
 ]}})};}

test('WARN comprobado continúa; BLOCKER, informe no verificable y severidad desconocida detienen',()=>{
 assert.equal(authoringReviewBlocksProgress([{severity:'WARN',code:'STYLE'}]),false);
 assert.equal(authoringReviewBlocksProgress([{severity:'BLOCKER',code:'DEMAND_CONFLICT'}]),true);
 assert.equal(authoringReviewBlocksProgress([{severity:'WARN',code:'REVIEW_EVIDENCE_UNVERIFIABLE'}]),true);
 assert.equal(authoringReviewBlocksProgress([{severity:'WARN',code:'DEMAND_CONFLICT',progressBlocking:true}]),true);
 assert.equal(authoringReviewBlocksProgress([{code:'UNKNOWN'}]),true);
});
test('diseño recuperable expone último artefacto y contadores exactos sin prompts',()=>{
 const cp:any=checkpoints();cp.stage_DESIGN_workshop={reviewInput:'PROMPT PRIVADO'};
 const result=projectAuthoringOperation(op,cp);
 assert.equal(result.progress.designRecovery.canRetry,true);
 assert.equal(result.progress.designRecovery.sourceHash,authoringBudgetHash(design));
 assert.equal(result.progress.executionSummary.units[0].repairs.used,1);
 assert.equal(result.progress.executionSummary.units[0].repairs.limit,2);
 assert.equal(result.progress.executionSummary.calls.used,1);
 assert.equal(result.progress.executionSummary.tokens.used,15);
 assert.equal(JSON.stringify(result).includes('PROMPT PRIVADO'),false);
 assert.deepEqual(op.progress,{errorCode:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'});
});
test('firma, identidad, hash y agotamiento no permiten reintento de diseño',()=>{
 for(const tamper of [(cp:any)=>cp.designRecovery.value.phasePlan[0].name='alterado',
 (cp:any)=>cp.designRecovery=sealReviewUnitCheckpoint({...cp.designRecovery,operationId:'otro'}),
 (cp:any)=>cp.designRecovery=sealReviewUnitCheckpoint({...cp.designRecovery,sourceHash:'errado'})]){
  const cp=checkpoints();tamper(cp);assert.equal(projectAuthoringOperation(op,cp).progress.designRecovery,undefined);
 }
 const cp:any=checkpoints();cp.executionBudget.budget.entries.push({...cp.executionBudget.budget.entries[0],key:'second'});
 cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 assert.equal(projectAuthoringOperation(op,cp).progress.designRecovery.canRetry,false);
});
test('reserva desconocida conserva estimación y bloquea reanudación aunque otro checkpoint exista',()=>{
 const cp:any=checkpoints();Object.assign(cp.executionBudget.budget.entries[0],{state:'RESERVED',usage:undefined});cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 const result=projectAuthoringOperation({...op,progress:{resumeAvailable:true}},cp);
 assert.equal(result.progress.resumeAvailable,false);
 assert.equal(result.progress.executionSummary.tokens.used,60);
 assert.equal(result.progress.executionSummary.unsettledCalls,1);
 assert.equal(result.progress.designRecovery.canRetry,false);
 assert.equal(result.progress.reconciliationRequired,true);
});
test('diseño validado no sustituye la recuperación de pregunta ni habilita retry',()=>{
 const cp:any=checkpoints();cp.designRecovery=sealReviewUnitCheckpoint({...cp.designRecovery,state:'VALIDATED'});
 assert.equal(projectAuthoringOperation(op,cp).progress.designRecovery,undefined);
 const invalid=checkpoints();invalid.executionBudget.budget.limits.repairsPerUnit=100;
 assert.equal(projectAuthoringOperation(op,invalid).progress.executionSummary,undefined);
 assert.equal(projectAuthoringOperation(op,invalid).progress.designRecovery.canRetry,false);
});

test('la regeneración focal se limita a la unidad objetivo y referencia el artefacto del docente',()=>{
 const base={systemPrompt:'system',userPrompt:'pregunta base'},artifact={item:{id:'item-2',question:'Versión conservada',scenario:'Caso',expectedSolution:'Respuesta',hints:['Pista original']}};
 const directive={kind:'MANUAL_QUESTION_REGENERATION',unit:'phase_1_item_2',target:{itemId:'item-2'},sourceArtifactHash:authoringBudgetHash(artifact),
  referenceArtifact:artifact,reason:'Completar el contexto de esta pregunta'};
 const other=applyManualQuestionRegeneration(base,directive,{unit:'phase_1_item_1',itemId:'item-1'});
 assert.equal(other,base,'Las preguntas fuera del destino conservan exactamente el prompt original.');
 const selected=applyManualQuestionRegeneration(base,directive,{unit:'phase_1_item_2',itemId:'item-2'});
 assert.notEqual(selected.userPrompt,base.userPrompt);
 assert.match(selected.userPrompt,/REGENERACIÓN FOCAL/);
 assert.match(selected.userPrompt,/Completar el contexto de esta pregunta/);
 assert.match(selected.userPrompt,/Versión conservada/);
 assert.equal(selected.systemPrompt,base.systemPrompt);
 assert.deepEqual(manualQuestionRegenerationCheckpointKeys({reviewUnit:'review_1',itemId:'item-2'}),[
  'stage_COHERENCE_REVIEW_review_1',`reviewUnit_${crypto.createHash('sha256').update('item-2').digest('hex').slice(0,40)}`
 ]);
 assert.throws(()=>manualQuestionRegenerationCheckpointKeys({reviewUnit:'../bad',itemId:'item-2'}),e=>e.code==='AUTHORING_MANUAL_REGENERATION_TARGET_INVALID');
});

test('solo habilita regenerar una pregunta recuperada íntegra y con presupuesto confirmado',()=>{
 const artifact={phaseIndex:0,itemIndex:1,itemId:'item-2',item:{id:'item-2',question:'Pregunta conservada'}};
 const failed={...op,stage:'COHERENCE_REVIEW',progress:{errorCode:'AUTHORING_REVIEW_INCONSISTENT',unit:'phase_1_item_2'}};
 const cp:any={manualReviewArtifact:sealReviewUnitCheckpoint({...binding,kind:'QUESTION',unit:'phase_1_item_2',errorCode:'AUTHORING_REVIEW_INCONSISTENT',
   artifact,artifactHash:authoringBudgetHash(artifact)}),
  executionBudget:sealReviewUnitCheckpoint({...binding,budget:{version:1,limits:{calls:10,tokens:1000,costUsd:1,repairsPerUnit:2,repairsGlobal:5,formatPerUnit:1,reportsPerUnit:3,assessmentPerUnit:1},entries:[
   {key:'initial',group:'ITEM:item-2',kind:'INITIAL',state:'SETTLED',tokens:100,costUsd:.01,usage:{inputTokens:60,outputTokens:40,estimatedCostUsd:.01}}
  ]}})};
 const projected=projectAuthoringOperation(failed,cp);
 assert.equal(projected.progress.actionAvailability.regenerateManualQuestion,true);
  assert.equal(projected.progress.actionAvailability.regenerateManualComponent,true);
 assert.equal(projected.progress.manualReviewArtifact.artifactHash,cp.manualReviewArtifact.artifactHash);
 const removedArtifact={...artifact,removedFromActiveDraft:true};
 cp.manualReviewArtifact=sealReviewUnitCheckpoint({...cp.manualReviewArtifact,artifact:removedArtifact,artifactHash:authoringBudgetHash(removedArtifact)});
 assert.equal(projectAuthoringOperation(failed,cp).progress.actionAvailability.regenerateManualQuestion,false);
 assert.equal(projectAuthoringOperation(failed,cp).progress.actionAvailability.regenerateManualComponent,false);
 const restored={...artifact};cp.manualReviewArtifact=sealReviewUnitCheckpoint({...cp.manualReviewArtifact,artifact:restored,artifactHash:authoringBudgetHash(restored)});
 cp.executionBudget.budget.limits.calls=1;cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 const exhausted=projectAuthoringOperation(failed,cp);
 assert.equal(exhausted.progress.actionAvailability.regenerateManualQuestion,false);
 assert.match(exhausted.progress.manualQuestionRegenerationAvailabilityReason,/presupuesto/);
});


test('escalamiento firmado permite aceptar aun con reparación agotada y rechaza evidencia ajena o manipulada',()=>{
 const cp:any=checkpoints();
 cp.executionBudget.budget.entries.push({...cp.executionBudget.budget.entries[0],key:'second'});cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 cp.humanEscalation=sealReviewUnitCheckpoint({...binding,requestId:'request-human',artifactHash:'artifact',findingsHash:'findings',unit:'DESIGN',mode:'PLAN',content:design,
  issues:[{severity:'BLOCKER',code:'UNPREPARED_DEMAND'}],errorCode:op.progress.errorCode});
 assert.equal(projectAuthoringOperation(op,cp).progress.humanEscalation.canAccept,true);
 assert.equal(projectAuthoringOperation(op,cp).progress.designRecovery.canRetry,false);
 const good=structuredClone(cp.humanEscalation);
 cp.humanEscalation.content.phasePlan[0].name='tampered';assert.equal(projectAuthoringOperation(op,cp).progress.humanEscalation,undefined);
 cp.humanEscalation=sealReviewUnitCheckpoint({...good,tenantId:'other'});assert.equal(projectAuthoringOperation(op,cp).progress.humanEscalation,undefined);
 cp.humanEscalation=good;cp.humanDecisions=[sealReviewUnitCheckpoint({...good,decisionId:'synthetic',actorId:'teacher',acceptedAt:1,reason:'Fixture'})];
 assert.equal(projectAuthoringOperation(op,cp).progress.humanEscalation,undefined);
 assert.equal(projectAuthoringOperation(op,cp).progress.humanDecisions[0].reason,'Fixture');
 cp.humanDecisions=[];cp.executionBudget.budget.entries[0].state='RESERVED';cp.executionBudget=sealReviewUnitCheckpoint(cp.executionBudget);
 assert.equal(projectAuthoringOperation(op,cp).progress.humanEscalation.canAccept,false);
 assert.equal(projectAuthoringOperation({...op,status:'CANCELLED'},cp).progress.humanEscalation,undefined);
});

test('el inventario habilita adopción solo para diseño FULL validado y firmado, sin depender de saldo de IA',()=>{
 const value={pedagogicalDesignVersion:2,objective:'Resolver y justificar',rubricPlan:[{id:'c1',name:'Razonamiento',weight:100}],
  phasePlan:[{name:'Fase 1',learningGoal:'Aplicar',difficultyBand:'FOUNDATION',itemCount:1,activities:[{activityId:'a1',purpose:'Resolver',responseDemand:{product:'Resultado justificado'}}]}]};
 const cp:any=checkpoints();cp.designRecovery=sealReviewUnitCheckpoint({...binding,value,sourceHash:authoringBudgetHash(value),state:'VALIDATED'});
 const failed={...op,scope:'FULL'};
 const result=projectAuthoringOperation(failed,cp);
 assert.equal(result.progress.actionAvailability.incorporateRecoveredDesign,true);
 assert.equal(result.progress.recoverableInventory.entries.find((entry:any)=>entry.key==='designRecovery').canIncorporate,true);
 const reviewing=structuredClone(cp);reviewing.designRecovery=sealReviewUnitCheckpoint({...reviewing.designRecovery,state:'REVIEWING'});
 assert.equal(projectAuthoringOperation(failed,reviewing).progress.actionAvailability.incorporateRecoveredDesign,false);
 const tampered=structuredClone(cp);tampered.designRecovery.value.objective='Alterado sin firma';
 assert.equal(projectAuthoringOperation(failed,tampered).progress.actionAvailability.incorporateRecoveredDesign,false);
 const noLedger=structuredClone(cp);delete noLedger.executionBudget;
 assert.equal(projectAuthoringOperation(failed,noLedger).progress.actionAvailability.incorporateRecoveredDesign,false);
 assert.equal(projectAuthoringOperation({...failed,scope:'PHASES'},cp).progress.actionAvailability.incorporateRecoveredDesign,false);
 assert.equal(projectAuthoringOperation({...failed,status:'CANCELLED'},cp).progress.actionAvailability.incorporateRecoveredDesign,false);
 const unsettled=structuredClone(cp);unsettled.executionBudget.budget.entries[0].state='RESERVED';
 unsettled.executionBudget=sealReviewUnitCheckpoint(unsettled.executionBudget);
 assert.equal(projectAuthoringOperation(failed,unsettled).progress.actionAvailability.incorporateRecoveredDesign,false);
});

test('inventario conserva las cuatro fases y solo Q1/Q2 recibidas, con procedencia y sin aprobar evidencia sin recibo',()=>{
 const fourPhaseDesign={phasePlan:Array.from({length:4},(_,index)=>({name:`Fase ${index+1}`,activities:[{activityId:`act_${index+1}`}]}))};
 const question=(id:string)=>({id,question:`Consigna ${id}`,hints:[`Pista ${id}-1`,`Pista ${id}-2`,`Pista ${id}-3`]});
 const itemOne=question('q1'),itemTwo=question('q2'),editedOne={...itemOne,hints:['Pista editada por docente','Pista 2','Pista 3']};
 const cp:any={stage_DESIGN_workshop:{stage:'DESIGN',unit:'workshop',output:fourPhaseDesign,reviewInput:{userPrompt:'PROMPT PRIVADO'},promptHash:'a'.repeat(64)},
  stage_QUESTION_ITEM_phase_1_item_1:{stage:'QUESTION_ITEM',unit:'phase_1_item_1',output:{item:itemOne},sourceRevision:1},
  stage_QUESTION_ITEM_phase_1_item_2:{stage:'QUESTION_ITEM',unit:'phase_1_item_2',output:{item:itemTwo},sourceRevision:1},
  stage_ITEM_ASSESSMENT_phase_1_item_1:{stage:'ITEM_ASSESSMENT',unit:'phase_1_item_1',output:{assessment:{status:'PASS'}},sourceRevision:1},
  stage_ITEM_ASSESSMENT_phase_1_item_2:{stage:'ITEM_ASSESSMENT',unit:'phase_1_item_2',output:{assessment:{status:'PENDING'}},sourceRevision:1},
  manualReviewArtifact:{kind:'QUESTION',unit:'phase_1_item_1',artifact:{item:editedOne},artifactHash:authoringBudgetHash({item:editedOne}),baseRevision:1},
  assessment_q1:{status:'PASS',output:{score:5}},
  partialCandidate:{phases:[{items:[itemOne,itemTwo]}],sourceRevision:1}};
 const q1Receipt=sealReviewUnitCheckpoint({...binding,baseRevision:1,itemId:'q1',unit:'phase_1_item_1',status:'PASS',issues:[],contentHash:'b'.repeat(64)});
 cp[`reviewUnit_${crypto.createHash('sha256').update('q1').digest('hex').slice(0,40)}`]=q1Receipt;
 const responseRequestId='question_item_operation_phase_1_item_2';
 const capture={simulated:true,attemptCount:1,response:{requestId:responseRequestId,status:'COMPLETED',output:{item:itemTwo},
  modelMetadata:{provider:'mock-provider',model:'mock-gpt-4o'},usage:{inputTokens:10,outputTokens:20,cachedTokens:0,estimatedCostUsd:0.001}}};
 const responseReceipt:any={version:1,tenantId:'tenant',draftId:'draft',operationId:'operation',sourceRevision:1,operationRequestHash:'request',
  dispatchKey:'c'.repeat(64),providerRequestId:responseRequestId,providerRequestHash:'d'.repeat(64),leaseToken:null,capture,receivedAt:1};
 const responseReceiptBinding={version:responseReceipt.version,tenantId:responseReceipt.tenantId,draftId:responseReceipt.draftId,operationId:responseReceipt.operationId,
  sourceRevision:responseReceipt.sourceRevision,operationRequestHash:responseReceipt.operationRequestHash,dispatchKey:responseReceipt.dispatchKey,
  providerRequestId:responseReceipt.providerRequestId,providerRequestHash:responseReceipt.providerRequestHash,leaseToken:responseReceipt.leaseToken,capture};
 responseReceipt.receiptHash=crypto.createHash('sha256').update(canonicalAuthoringJson(responseReceiptBinding)).digest('hex');
 cp[`responseReceipt_${crypto.createHash('sha256').update(responseRequestId).digest('hex').slice(0,40)}`]=responseReceipt;
 const projected=projectAuthoringOperation({...op,baseRevision:1,status:'FAILED'},cp).progress.recoverableInventory;
 const questions=projected.entries.filter((row:any)=>row.kind==='QUESTION_OR_PHASE'&&row.source==='STAGE_OUTPUT');
 assert.equal(projected.sourceRevision,1);
 assert.equal(projected.entries.find((row:any)=>row.key==='stage_DESIGN_workshop').artifact.phasePlan.length,4);
 assert.equal(questions.length,2,'no se inventan Q3 o Q4');
 assert.equal(questions.reduce((sum:number,row:any)=>sum+row.artifact.item.hints.length,0),6);
 assert.equal(projected.entries.find((row:any)=>row.key==='assessment_q1').state,'NOT_ASSESSED','un status PASS sin firma no se trata como revisión confiable');
 assert.equal(projected.entries.find((row:any)=>row.key.startsWith('reviewUnit_')).state,'REVIEW_RECEIPT_VERIFIED','el recibo verificable de Q1 se distingue de Q2');
 const received=projected.entries.find((row:any)=>row.kind==='PROVIDER_RESPONSE_RECEIPT');
 assert.equal(received.requestId,responseRequestId,'la respuesta durable conserva el requestId inspeccionable');
 assert.equal(received.receiptIntegrity,'VERIFIED');
 assert.equal(received.state,'RECEIVED_NOT_ASSESSED','respuesta del proveedor no equivale a revisión pedagógica');
 assert.equal(projected.entries.find((row:any)=>row.key==='manualReviewArtifact').preferredForInspection,true,'la edición docente prima para inspección y conserva la salida original');
 assert.equal(JSON.stringify(projected).includes('PROMPT PRIVADO'),false,'el inventario nunca entrega prompts');
 assert.equal(projected.entries.some((row:any)=>row.key==='stage_QUESTION_ITEM_phase_1_item_3'),false);
});
