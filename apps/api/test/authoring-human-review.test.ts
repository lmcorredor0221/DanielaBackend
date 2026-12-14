import {withAuthoredSupportHints} from '../src/application/authoring/item-assessment.service.js';
import test from 'node:test';
import {resolveItemSupportPlan} from '@plataforma/contracts';
import assert from 'node:assert/strict';
import {ensurePedagogicalQuality} from '../src/application/authoring/pedagogical-quality.service.js';
import {humanReviewIdentity,classifyAuthoringReviewState,manualReviewInputHash} from '../src/application/authoring/human-review.js';
import {authoringReviewBlocksProgress} from '../src/application/authoring/operation-diagnostics.js';
import {AuthoringGenerationResumeSchema} from '../../../packages/contracts/src/api/authoring.schema.js';
import {applyManualQuestionArtifactEdit,removeManualQuestionArtifact} from '../src/application/authoring/manual-artifact-edit.js';
const value=()=>({phasePlan:[{activities:[{activityId:'a1',preparation:{support:'Una tabla de datos.'},responseDemand:{product:'Formula una conclusión.'},evidenceUnits:[{id:'e1',description:'Conclusión propia.'}]}]}]});
const input=()=>({mode:'PLAN' as const,value:value(),context:{instruction:'Formula una conclusión'},maxRepairs:1});
const review=(v:any)=>{const a=v.phasePlan[0].activities[0],root='phasePlan[0].activities[0]';return {status:'NEEDS_REVIEW',issues:[{
 planPreparation:{kind:'MISSING_INTENT',supportKind:'RESOURCE',relation:'BACKGROUND'},path:root+'.preparation.support',quote:a.preparation.support,message:'Falta concretar la orientación.',
 evidenceRefs:[{source:'PLAN',path:root+'.responseDemand.product',quote:a.responseDemand.product},{source:'PLAN',path:root+'.evidenceUnits[0].description',quote:a.evidenceUnits[0].description}]}]}};
async function stopped(){let request:any,calls=0;await assert.rejects(ensurePedagogicalQuality({...input(),onHumanEscalation:async r=>{request=r},run:async(stage,_unit,prompt)=>{
 calls++;const content=JSON.parse(prompt.userPrompt).content;return stage==='PEDAGOGICAL_REPAIR'?content:review(content);
}}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_NO_PROGRESS'});return {request,calls};}
test('última corrección sin progreso conserva snapshot revisado y hallazgos, sin aceptación automática',async()=>{
 const {request,calls}=await stopped();assert.equal(calls,2);assert.equal(request.unit,'DESIGN');assert.equal(request.issues[0].severity,'BLOCKER');assert.deepEqual(request.value,value());assert.equal(request.decisionId,undefined);
});
test('decisión confiable del contenido exacto continúa sin nuevas llamadas y conserva severidad',async()=>{
 const {request}=await stopped();const decision={...request,decisionId:'synthetic-decision',actorId:'fixture-teacher',acceptedAt:1,reason:'Decisión sintética de prueba'};
 const result=await ensurePedagogicalQuality({...input(),resolveHumanDecision:identity=>identity.artifactHash===decision.artifactHash?decision:undefined,run:async()=>{throw Error('No repetir llamadas agotadas')}});
 assert.equal(result.issues[0].severity,'BLOCKER');assert.equal(result.issues[0].humanAcceptance.decisionId,decision.decisionId);
 assert.equal(authoringReviewBlocksProgress(result.issues),true);assert.equal(authoringReviewBlocksProgress(result.issues,[decision.decisionId]),false);
});
test('cambiar contenido, contexto o destino invalida la aceptación',async()=>{
 const a=input(),hash=humanReviewIdentity(a,a.value).artifactHash;
 const changed=value();changed.phasePlan[0].activities[0].preparation.support='Otra ayuda';
 assert.notEqual(humanReviewIdentity(a,changed).artifactHash,hash);
 assert.notEqual(humanReviewIdentity({...a,context:{instruction:'Nuevo objetivo'}},a.value).artifactHash,hash);
 assert.notEqual(humanReviewIdentity({...a,scope:'ITEM',targetItem:{phaseIndex:0,itemIndex:0}},a.value).artifactHash,hash);
});
test('errores estructurales e informes inválidos no generan opción de aceptación',async()=>{
 let requests=0;
 await assert.rejects(ensurePedagogicalQuality({...input(),maxRepairs:0,validate:()=>['Falta un ID'],onHumanEscalation:async()=>{requests++},run:async()=>{throw Error('No revisar estructura inválida')}}),{code:'AUTHORING_PEDAGOGICAL_REPAIR_EXHAUSTED'});
 await assert.rejects(ensurePedagogicalQuality({...input(),onHumanEscalation:async()=>{requests++},run:async()=>{throw Object.assign(Error('Informe inválido'),{code:'AUTHORING_REVIEW_INCONSISTENT'})}}),{code:'AUTHORING_REVIEW_INCONSISTENT'});
 assert.equal(requests,0);
});
test('contrato exige motivo y hashes, no permite aprobación o severidad enviada por cliente',()=>{
 const body={expectedRevision:1,recovery:{action:'ACCEPT_OBSERVATIONS',requestId:'a'.repeat(64),artifactHash:'b'.repeat(64),findingsHash:'c'.repeat(64),reason:'Decisión sintética'}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse(body).success,true);
 for(const recovery of [{...body.recovery,reason:' '},{...body.recovery,artifactHash:'invalid'},{...body.recovery,severity:'WARN'},{...body.recovery,approved:true}])assert.equal(AuthoringGenerationResumeSchema.body.safeParse({...body,recovery}).success,false);
});

test('recuperación conserva las pistas autoradas exactas y no sobreescribe las del proveedor',()=>{
 const item={activityPlan:{activityId:'a1'},hints:['¿Qué operación permite despejar la incógnita?','Comprueba tu resultado en la igualdad inicial.']};
 const raw={version:3,requirements:[],supportHints:[]};
 const first=withAuthoredSupportHints(item,structuredClone(raw)),resumed=withAuthoredSupportHints(item,JSON.parse(JSON.stringify(raw)));
 assert.deepEqual(resumed,first);assert.equal(resumed.supportHints.length,2);assert.equal(resumed.supportHints[0].status,'DRAFT');
 assert.deepEqual(raw.supportHints,[]);
 const supplied={...raw,supportHints:[{id:'original',text:'Pista conservada del proveedor.'}]};assert.deepEqual(withAuthoredSupportHints(item,supplied),supplied);
});

test('el informe del LLM no puede atribuir aceptación docente inexistente',async()=>{
 const output=await ensurePedagogicalQuality({...input(),run:async()=>{
  const reported=review(value());reported.issues[0].planPreparation.kind='UNCERTAIN';reported.issues[0].planPreparation.relation='UNDETERMINED';
  (reported.issues[0] as any).humanAcceptance={decisionId:'invented',actorId:'teacher'};return reported;
 }});
 assert.equal(output.issues[0].severity,'WARN');assert.equal(output.issues[0].humanAcceptance,undefined);
});

test('la clasificación separa informe inválido, defecto demostrado, revisión ausente y decisión humana',()=>{
 const invalid=classifyAuthoringReviewState({errorCode:'AUTHORING_REVIEW_INCONSISTENT',stage:'COHERENCE_REVIEW',hasArtifact:true,failed:true,retryReviewAvailable:true});
 assert.equal(invalid.contentValidity,'NOT_ASSESSED');assert.equal(invalid.reviewValidity,'INVALID_REPORT');assert.equal(invalid.teacherDecision,'PENDING');
 assert.equal(invalid.actions.inspect,true);assert.equal(invalid.actions.recordManualReview,true);assert.equal(invalid.actions.publish,false);
 const recorded=classifyAuthoringReviewState({errorCode:'AUTHORING_REVIEW_INCONSISTENT',stage:'COHERENCE_REVIEW',hasArtifact:true,failed:true,manualDecision:'CONTINUE_DRAFT'});
 assert.equal(recorded.teacherDecision,'CONTINUE_DRAFT');assert.equal(recorded.contentValidity,'NOT_ASSESSED');assert.equal(recorded.reviewValidity,'INVALID_REPORT');
 assert.equal(recorded.actions.recordManualReview,false);assert.equal(recorded.actions.publish,false);
 const defect=classifyAuthoringReviewState({errorCode:'AUTHORING_RESOURCE_NUMERIC_INCONSISTENT',stage:'QUESTION_ITEM',hasArtifact:true,failed:true});
 assert.equal(defect.contentValidity,'DEFECT_CONFIRMED');assert.equal(defect.reviewValidity,'NOT_VALIDATED');
 const structural=classifyAuthoringReviewState({errorCode:'AUTHORING_CONTENT_INCOMPLETE',stage:'COHERENCE_REVIEW',hasArtifact:false,failed:true});
 assert.equal(structural.contentValidity,'STRUCTURAL_INVALID');assert.equal(structural.actions.inspect,false);
 const noReport=classifyAuthoringReviewState({errorCode:'AI_PROVIDER_ERROR',stage:'QUESTION_ITEM',hasArtifact:false,failed:true});
 assert.equal(noReport.reviewValidity,'NOT_VALIDATED');assert.equal(noReport.actions.publish,false);
});

test('decisión manual tiene huella propia y no acepta metadatos de veredicto del cliente',()=>{
 const base={expectedRevision:1,recovery:{action:'RECORD_MANUAL_REVIEW',artifactHash:'b'.repeat(64),decision:'CONTINUE_DRAFT',reason:'Inspección manual'}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse(base).success,true);
 assert.equal(manualReviewInputHash(base.recovery),manualReviewInputHash({...base.recovery,reason:' Inspección manual '}));
 for(const recovery of [{...base.recovery,approved:true},{...base.recovery,status:'PASS'},{...base.recovery,decision:'ACCEPT_OBSERVATIONS'},
   {...base.recovery,artifactHash:'bad'},{...base.recovery,reason:' '}])
  assert.equal(AuthoringGenerationResumeSchema.body.safeParse({...base,recovery}).success,false);
});

test('edición recuperada admite guardar incompleto, retira evaluación derivada y mantiene privados los campos docentes',()=>{
 const source={kind:'QUESTION',artifactHash:'old',artifact:{phaseIndex:0,itemIndex:1,question:'Original',scenario:'Caso',expectedSolution:'x=2',
  hints:['Pista original'],item:{id:'q2',question:'Original',q:'Original',prompt:'Original',scenario:'Caso',expectedSolution:'x=2',
   mathVerification:{kind:'NUMERIC'},expectedAnswerRegexes:['2'],assessmentSpec:{requirements:[{id:'req1'}],
    supportHints:[{id:'hint1',level:1,strategy:'GUIDED_QUESTION',text:'Pista original completa.',status:'REVIEWED'}],
    supportPlan:{type:'TABLE',trigger:'INITIAL',rows:['Dato'],columns:['x'],reviewed:true}}}}};
 const result=applyManualQuestionArtifactEdit(source,{question:'',scenario:'',expectedSolution:'',explanation:'',hints:[],
  supportPlan:{type:'NONE',trigger:'ON_REQUEST',rows:[],columns:[],reviewed:true}});
 assert.equal(result.artifact.question,'');assert.equal(result.artifact.item.question,'');assert.equal(result.artifact.item.q,'');assert.equal(result.artifact.item.prompt,'');
 assert.equal(result.artifact.item.expectedSolution,'');assert.deepEqual(result.artifact.item.hints,[]);assert.equal(result.artifact.item.supportPlan.reviewed,false);
 assert.equal(result.artifact.item.mathVerification,undefined);assert.equal(result.artifact.item.expectedAnswerRegexes,undefined);
 assert.deepEqual(result.artifact.item.assessmentSpec.requirements,source.artifact.item.assessmentSpec.requirements);
 const edited=result.artifact.item,original=source.artifact.item;
 assert.deepEqual(edited.assessmentSpec.supportHints,[]);
 assert.equal(edited.supportPlan.type,'NONE');
 assert.equal(edited.assessmentSpec.supportPlan,undefined);
 assert.equal(edited.assessmentSpec.supportPlanMode,undefined);
 assert.equal(original.assessmentSpec.supportPlan.type,'TABLE');
 const shared={supportPlan:{questionIds:[edited.id],plan:original.assessmentSpec.supportPlan}};
 assert.equal(resolveItemSupportPlan(shared,{id:edited.id})?.type,'TABLE');
 assert.equal(resolveItemSupportPlan(shared,edited),undefined);
 assert.deepEqual(source.artifact.item.assessmentSpec.supportHints,[{id:'hint1',level:1,strategy:'GUIDED_QUESTION',text:'Pista original completa.',status:'REVIEWED'}]);
 assert.equal(result.artifact.removedFromActiveDraft,false);
 assert.throws(()=>applyManualQuestionArtifactEdit(source,{hints:['Primera pista suficiente.','Segunda pista suficiente.','Tercera pista suficiente.','Cuarta pista suficiente.']}),
  {code:'AUTHORING_MANUAL_ARTIFACT_HINTS_INVALID'});
 assert.deepEqual(result.changedFields,['expectedSolution','explanation','hints','question','scenario','supportPlan']);
});

test('retirar una pregunta recuperada conserva el contenido y marca su destino pendiente',()=>{
 const source={kind:'QUESTION',artifact:{item:{id:'q2',question:'Conservar en historial'},removedFromActiveDraft:false}};
 const result=removeManualQuestionArtifact(source);
 assert.equal(result.artifact.removedFromActiveDraft,true);assert.equal(result.artifact.item.question,'Conservar en historial');
 assert.throws(()=>removeManualQuestionArtifact({...source,artifact:result.artifact}),{code:'AUTHORING_MANUAL_ARTIFACT_ALREADY_REMOVED'});
});

test('guardar edición de informe inválido deja la nueva versión sin validar y permite editar sin IA',()=>{
 const edited=classifyAuthoringReviewState({errorCode:'AUTHORING_REVIEW_INCONSISTENT',stage:'COHERENCE_REVIEW',hasArtifact:true,failed:true,
  manualArtifactEditable:true,manualArtifactEdited:true,retryReviewAvailable:true});
 assert.equal(edited.contentValidity,'NOT_ASSESSED');assert.equal(edited.reviewValidity,'NOT_VALIDATED');
 assert.equal(edited.actions.edit,true);assert.equal(edited.actions.retryReview,false);assert.equal(edited.actions.recordManualReview,true);assert.equal(edited.actions.publish,false);
 const removed=classifyAuthoringReviewState({errorCode:'AUTHORING_REVIEW_INCONSISTENT',stage:'COHERENCE_REVIEW',hasArtifact:true,failed:true,
  manualArtifactEditable:true,manualArtifactEdited:true,manualArtifactRemoved:true});
 assert.equal(removed.actions.edit,true);assert.equal(removed.actions.recordManualReview,false);
});

test('contratos de edición/retiro exigen hash y motivo y rechazan veredictos del cliente',()=>{
 const base={expectedRevision:1,recovery:{action:'SAVE_MANUAL_ARTIFACT',artifactHash:'a'.repeat(64),reason:'Edición local',fields:{question:'',hints:[]}}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse(base).success,true);
 const remove={expectedRevision:1,recovery:{action:'REMOVE_MANUAL_ARTIFACT',artifactHash:'b'.repeat(64),reason:'Retiro docente'}};
 assert.equal(AuthoringGenerationResumeSchema.body.safeParse(remove).success,true);
 for(const recovery of [{...base.recovery,approved:true},{...base.recovery,artifactHash:'bad'},
   {...base.recovery,reason:' '},{...base.recovery,fields:{question:'x',status:'PASS'}},
   {...base.recovery,fields:{question:'x',hints:['pista corta']}},
   {...base.recovery,fields:{question:'x',hints:['Pista uno que es suficiente.','Pista dos que es suficiente.','Pista tres que es suficiente.','Pista cuatro que es suficiente.']}},
   {...remove.recovery,approved:true},{...remove.recovery,reason:' '}])
  assert.equal(AuthoringGenerationResumeSchema.body.safeParse({...base,recovery}).success,false);
});
