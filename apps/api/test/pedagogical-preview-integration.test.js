import test from 'node:test';
import assert from 'node:assert/strict';
import {withTestDb} from './helpers/db.js';
import {seedGradingFixture} from './helpers/grading-fixture.js';
import {AuthoringDraftService} from '../dist/application/authoring/draft-service.js';
import {AuthoringPreviewService} from '../dist/application/authoring/preview.service.js';
import {PgAssessmentPolicyRepository} from '../dist/infrastructure/pg/assessment-policy.repo.js';
import {PgItemResultRepository} from '../dist/infrastructure/pg/item-result.repo.js';
import {executeQuestionWorkshopTurn} from '../dist/application/question-workshop-turn.js';
import {withTenant} from '../dist/db/tenant-context.js';
import {previewLearningContent} from '../dist/application/authoring/preview-recovery.js';
import {resolveAssessmentPolicy} from '@plataforma/contracts';
import {pedagogicalWelcomeFacts,pedagogicalWelcomeSourceHash,pedagogicalWelcomeText} from '@plataforma/domain';
import {saveControlledPedagogicalReview} from './helpers/controlled-authoring-review.js';

function withPedagogicalWelcome(title,config,policySnapshot) {
 const policy=resolveAssessmentPolicy(policySnapshot,config.assessmentPolicyOverride).policy;
 const facts=pedagogicalWelcomeFacts(title,config,policy),opening='Te acompañaré a analizar cada decisión con calma.';
 config.pedagogicalWelcome={schemaVersion:1,sourceHash:pedagogicalWelcomeSourceHash(title,config,policy),opening,
  text:pedagogicalWelcomeText(opening,facts),publicRules:facts.publicRules,generatedAt:Date.now(),provider:'fixture',model:'fixture',
  promptVersion:'fixture',inputTokens:0,outputTokens:0};
 return config;
}

async function createDraftWithWelcome(drafts,actor,policySnapshot,title,subjectId,config,publication) {
 let draft=await drafts.create(actor,{title,subjectId,config,publication});
 const normalizedConfig=structuredClone(draft.config);
 withPedagogicalWelcome(title,normalizedConfig,policySnapshot);
 draft=await drafts.update(actor,draft.id,{title,subjectId,config:normalizedConfig,publication:draft.publication,expectedRevision:draft.revision});
 return draft;
}

test('changing evaluation parameters and optional supports does not invalidate learner progress',()=>{
 const base={phases:[{items:[{id:'question-1',question:'Same question',scenario:'Same case',assessmentSpec:{version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',
  requirements:[{id:'evidence',criterionId:'criterion-1',kind:'CONTENT',rules:[{id:'r1',text:'Old acceptance rule'}],behavior:{allowExplicitAbsence:false}}],
  supportPlan:{type:'NONE',trigger:'ON_REQUEST'}}}]}]};
 const updated=structuredClone(base),spec=updated.phases[0].items[0].assessmentSpec;
 spec.requirements[0].rules[0].text='Updated, contextual acceptance rule';spec.requirements[0].behavior.allowExplicitAbsence=true;
 spec.supportPlan={type:'TABLE',trigger:'ON_REQUEST',rows:['Hecho','Interpretación'],columns:['Relato','Idea']};
 assert.equal(previewLearningContent(base),previewLearningContent(updated));
 updated.phases[0].items[0].question='Different question';
 assert.notEqual(previewLearningContent(base),previewLearningContent(updated));
});

test('preview and publication share partial correction, zero helps, replay, evidence and private diagnostics',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool,undefined,{workshopCount:0}),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  f.policy.allowAutomaticEvaluation=true;
  const policySnapshot=await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,f.policy);
  const config=structuredClone(f.config);config.evalMode='Automática';config.minConfidence=75;
  config.responsePolicy={version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'};
  const item=config.phases[0].items[0];delete item.mathVerification;delete item.expectedSolution;
  item.question='Elige A o B y explica qué testimonio la respalda.';item.expectedSolution='A con testimonio privado.';
  item.assessmentSpec={version:2,responseType:'CHOICE_WITH_REASON',evidencePolicy:'PARAPHRASE_ALLOWED',options:['A','B'],requirements:[
   {id:'choice',criterionId:'crit1',label:'La elección',description:'Elige A',kind:'CHOICE'},
   {id:'support',criterionId:'crit1',label:'El respaldo',description:'Explica el testimonio',kind:'EVIDENCE'}]};
  const drafts=new AuthoringDraftService(pool);
  const draft=await createDraftWithWelcome(drafts,actor,policySnapshot,'Corrección contextual',f.subject,config,
   {targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Automática'});
  let dispatches=0;
  const ports={dispatch:async(request)=>{dispatches++;const data=JSON.parse(request.input.prompt),last=data.studentTurns.at(-1);const complete=last.text.includes('testimonio');return {
    status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,requirements:[
     {id:'choice',status:'MET',evidence:[{turn:1,quote:'A'}]},
     {id:'support',status:complete?'MET':'MISSING',evidence:complete?[{turn:last.turn,quote:last.text}]:[]} ]})}};}};
  const runtime={respond:async()=>({reply:'Revisa el respaldo.',generatedBy:'teacher',sourceIds:[],referencedSources:[]}),reviewHelp:async()=>({approved:true,issues:[]})};
  const preview=new AuthoringPreviewService(pool,runtime,ports);
  let state=await preview.startPreview(actor,draft.id,draft.revision);
  const first={intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:state.currentItem.revision,studentMessage:'A',requestId:'first'};
  const twins=await Promise.all([preview.executeTurn(actor,state.previewId,first),preview.executeTurn(actor,state.previewId,first)]);
  assert.deepEqual(twins[0],twins[1]);assert.equal(dispatches,1);state=twins[0];
  assert.equal(state.currentItem.diagnosis.status,'PARTIAL');assert.equal(state.currentItem.cycleIndex,0);
  assert.ok(state.permittedIntents.includes('SUBMIT_ANSWER'));
  // A new service instance reads durable progress and replays the same operation without another model call.
  const restarted=new AuthoringPreviewService(pool,runtime,ports);
  const resumed=await restarted.resume(actor,draft.id);
  assert.equal(resumed.previewId,state.previewId);assert.equal(resumed.currentItem.revision,state.currentItem.revision);
  assert.equal(resumed.lastResponse,'A');assert.equal(resumed.totals.attempts,1);assert.equal(resumed.totals.hints,0);
  assert.deepEqual(await restarted.executeTurn(actor,state.previewId,first),twins[0]);assert.equal(dispatches,1);
  const failing=new AuthoringPreviewService(pool,{respond:async()=>{throw new Error('Provider unavailable');}},ports);
  await assert.rejects(failing.executeTurn(actor,state.previewId,{intent:'REQUEST_HELP',itemId:item.id,expectedRevision:state.currentItem.revision,requestId:'failed-help'}),/Provider unavailable/);
  assert.deepEqual(await restarted.resume(actor,draft.id),resumed);
  await assert.rejects(restarted.executeTurn({...actor,userId:f.student,role:'estudiante'},state.previewId,first),/no encontrada/);
  await assert.rejects(restarted.executeTurn(actor,state.previewId,{...first,studentMessage:'B'}),/otra operación/);
  state=await preview.executeTurn(actor,state.previewId,{intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:state.currentItem.revision,studentMessage:'Lo respalda su testimonio.',requestId:'second'});
  assert.equal(state.status,'COMPLETED');assert.equal(state.workshopScore.subtotalPoints,20);assert.equal(state.sessionStats.totalHints,0);

  // Use a separate QA draft so review continuation can be tested with a real next question.
  const continuedConfig=structuredClone(config);
  continuedConfig.phases[0].items.push({...structuredClone(item),id:'item_math_2',question:'En el segundo testimonio, ¿qué evidencia respalda A?'});
  const continuedDraft=await createDraftWithWelcome(drafts,actor,policySnapshot,'Continuidad QA',f.subject,continuedConfig,
    {targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Automática'});
  let continued=await preview.startPreview(actor,continuedDraft.id,continuedDraft.revision,{purpose:'QA'});
  const previewTurn=async(intent,studentMessage,requestId)=>preview.executeTurn(actor,continued.previewId,{intent,itemId:item.id,
    expectedRevision:continued.currentItem.revision,studentMessage,requestId}).then(result=>(continued=result));
  continued=await previewTurn('SUBMIT_ANSWER','A','continue-initial');
  for(let cycle=1;cycle<=3;cycle++) {
   continued=await previewTurn('REQUEST_HELP','','continue-help-'+cycle);
   continued=await previewTurn('SUBMIT_ANSWER','A','continue-answer-'+cycle);
  }
  assert.equal(continued.currentItem.cycleIndex,3);
  assert.equal(continued.currentItem.attemptsCount,4);
  assert.ok(continued.permittedIntents.includes('REQUEST_REVIEW_AND_CONTINUE'));
  const callsBeforeClose=dispatches;
  continued=await previewTurn('REQUEST_REVIEW_AND_CONTINUE','','continue-close');
  assert.equal(dispatches,callsBeforeClose,'Review continuation does not call the LLM.');
  assert.equal(continued.currentItem.itemId,'item_math_2');
  assert.equal(continued.itemResults[0].status,'REVIEW_REQUIRED');
  assert.equal(continued.itemResults[0].points,null);
  assert.equal(continued.itemResults[0].closureReason,'LEARNER_REQUEST_AFTER_HELP_LIMIT');
  assert.equal(continued.currentItem.attemptsCount,0);
  assert.equal(continued.sessionStats.totalAttempts,4);
  assert.equal(continued.sessionStats.totalHints,3);

  const controlledReview=await saveControlledPedagogicalReview(drafts,actor,continuedDraft);
  assert.ok(controlledReview.requests.length>0,'la revisión usa el ejecutor determinístico de prueba');
  const continuedReview=controlledReview.reviewed;
  await drafts.approve(actor,continuedDraft.id,continuedReview.revision,continuedReview.contentHash);
  const continuedPublished=await drafts.publish(actor,continuedDraft.id,continuedReview.revision);
  const continuedAssignment=(await pool.query(`SELECT a.* FROM workshop_assignments a JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
    WHERE a.tenant_id=$1 AND a.workshop_id=$2 AND a.section_id=$3 LIMIT 1`,[f.tenant,continuedPublished.workshopId,f.section])).rows[0];
  const continuedVersion=(await pool.query('SELECT * FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=1',[f.tenant,continuedPublished.workshopId])).rows[0];
  const continuedSessionId='session_review_continue';
  await withTenant(pool,f.tenant,async client=>{
   await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version,scoring_policy,policy_snapshot)
     VALUES($1,$2,$3,$4,1,0,0,0,0,0,0,'ACTIVE',$5,$5,'[]',1,'QUESTION_HELP_V1',$6)`,[continuedSessionId,f.tenant,f.student,continuedAssignment.id,Date.now(),JSON.stringify(continuedVersion.config.assessmentPolicySnapshot)]);
   await PgItemResultRepository.initialize(client,f.tenant,continuedSessionId,continuedPublished.workshopId,1,Date.now());
  });
  const publishedTurn=async(command,key)=>withTenant(pool,f.tenant,async client=>{
   const session=(await client.query('SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[f.tenant,continuedSessionId])).rows[0];
   return executeQuestionWorkshopTurn(client,session,{tenantId:f.tenant,studentId:f.student,sessionId:continuedSessionId,userRole:'estudiante',...command,idempotencyKey:key},runtime,pool,ports);
  });
  let publishedState=await publishedTurn({intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:1,studentMessage:'A'},'published-initial');
  for(let cycle=1;cycle<=3;cycle++) {
   publishedState=await publishedTurn({intent:'REQUEST_HELP',itemId:item.id,expectedRevision:publishedState.currentItemResult.revision},'published-help-'+cycle);
   publishedState=await publishedTurn({intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:publishedState.currentItemResult.revision,studentMessage:'A'},'published-answer-'+cycle);
  }
  assert.ok(publishedState.permittedIntents.includes('REQUEST_REVIEW_AND_CONTINUE'));
  const closed=await publishedTurn({intent:'REQUEST_REVIEW_AND_CONTINUE',itemId:item.id,expectedRevision:publishedState.currentItemResult.revision,studentMessage:''},'published-close');
  assert.equal(closed.completed,false);
  assert.equal(closed.currentItemResult.itemId,'item_math_2');
  assert.equal(closed.itemResults[0].status,'REVIEW_REQUIRED');
  assert.equal(closed.itemResults[0].points,null);
  assert.equal(closed.itemResults[0].closureReason,'LEARNER_REQUEST_AFTER_HELP_LIMIT');
  assert.equal(closed.sessionStats.totalAttempts,4);
  assert.equal(closed.sessionStats.totalHints,3);
  assert.deepEqual(await publishedTurn({intent:'REQUEST_REVIEW_AND_CONTINUE',itemId:item.id,expectedRevision:publishedState.currentItemResult.revision,studentMessage:''},'published-close'),closed);
  const responseCount=(await pool.query('SELECT COUNT(*)::int AS n FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 AND item_id=$3',[f.tenant,continuedSessionId,item.id])).rows[0].n;
  assert.equal(responseCount,4,'Closing for review does not create an answer attempt.');

  const audits=await preview.diagnostics(actor,draft.id);assert.equal(audits.length,2);
  await assert.rejects(preview.diagnostics({...actor,userId:f.student,role:'estudiante'},draft.id));
  assert.equal((await drafts.get(actor,draft.id)).revision,draft.revision);
  const qa=await restarted.startPreview(actor,draft.id,draft.revision,{purpose:'QA'});
  assert.notEqual(qa.previewId,state.previewId);assert.equal((await restarted.resume(actor,draft.id)).previewId,state.previewId);
  // Publish in the disposable database only, then exercise the production adapter under its row lock.
  const controlledPublishedReview=await saveControlledPedagogicalReview(drafts,actor,draft);
  assert.ok(controlledPublishedReview.requests.length>0,'la revisión publicada usa el ejecutor determinístico de prueba');
  const review=controlledPublishedReview.reviewed;
  await drafts.approve(actor,draft.id,review.revision,review.contentHash);
  const published=await drafts.publish(actor,draft.id,review.revision);
  const assignment=(await pool.query('SELECT * FROM workshop_assignments WHERE tenant_id=$1 AND workshop_id=$2',[f.tenant,published.workshopId])).rows[0];
  const version=(await pool.query('SELECT * FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2',[f.tenant,assignment.workshop_id])).rows[0];
  const sid='session_parity';
  await withTenant(pool,f.tenant,async client=>{
   await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,current_phase_index,current_item_index,attempts_count,hints_count,total_attempts,total_hints,status,started_at,last_activity_at,log,version,scoring_policy,policy_snapshot)
     VALUES($1,$2,$3,$4,1,0,0,0,0,0,0,'ACTIVE',$5,$5,'[]',1,'QUESTION_HELP_V1',$6)`,[sid,f.tenant,f.student,assignment.id,Date.now(),JSON.stringify(version.config.assessmentPolicySnapshot)]);
   await PgItemResultRepository.initialize(client,f.tenant,sid,assignment.workshop_id,1,Date.now());
  });
  const send=async(revision,text,key)=>withTenant(pool,f.tenant,async client=>{
   const session=(await client.query('SELECT * FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[f.tenant,sid])).rows[0];
   return executeQuestionWorkshopTurn(client,session,{tenantId:f.tenant,studentId:f.student,sessionId:sid,userRole:'estudiante',intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:revision,studentMessage:text,idempotencyKey:key},runtime,pool,ports);
  });
  const p1=await send(1,'A','one');assert.equal(p1.currentItemResult.status,'AWAITING_REVISION');
  const p2=await send(p1.currentItemResult.revision,'Lo respalda su testimonio.','two');
  assert.equal(p2.completed,true);assert.equal(p2.itemResults[0].points,'20');
  assert.deepEqual(await send(p1.currentItemResult.revision,'Lo respalda su testimonio.','two'),p2);
  const rows=(await pool.query('SELECT cycle_index,attempt_number FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY attempt_number',[f.tenant,sid])).rows;
  assert.deepEqual(rows,[{cycle_index:0,attempt_number:1},{cycle_index:0,attempt_number:2}]);
  const editable=await drafts.create(actor,{title:'Draft invalidation',subjectId:f.subject,config});
  const changed=structuredClone(editable.config);changed.phases[0].items[0].question='Otra consigna diferente.';
  const saved=await drafts.update(actor,editable.id,{title:editable.title,subjectId:f.subject,config:changed,expectedRevision:editable.revision});
  assert.equal(saved.config.phases[0].items[0].assessmentSpec,undefined);
  await assert.rejects(preview.startPreview(actor,saved.id,saved.revision),/evaluaci|requisitos/i);
  const migrationDraft=await drafts.create(actor,{title:'Safe migration',subjectId:f.subject,config});
  const migrating=await preview.startPreview(actor,migrationDraft.id,migrationDraft.revision);
  const partial=await preview.executeTurn(actor,migrating.previewId,{...first,requestId:'migration'});
  const assessmentOnly=structuredClone(migrationDraft.config);assessmentOnly.phases[0].items[0].assessmentSpec.requirements[0].description='Acepta A y su paráfrasis.';
  assessmentOnly.assessmentDefaults={behavior:{inference:'SUPPORTED',evidencePlacement:'EMBEDDED_ALLOWED',evidenceReuse:'ALLOW_REUSE',allowExplicitAbsence:false,minimumDistinctEvidence:0},rules:[],supportGuidance:'Usa evidencia de la pregunta.'};
  const updated=await drafts.update(actor,migrationDraft.id,{title:migrationDraft.title,subjectId:f.subject,config:assessmentOnly,expectedRevision:migrationDraft.revision});
  const adopted=await restarted.adoptAssessmentRevision(actor,migrating.previewId);
  assert.equal(adopted.draftRevision,updated.revision);assert.equal(adopted.lastResponse,'A');
  assert.deepEqual(adopted.currentItem,partial.currentItem);assert.deepEqual(adopted.totals,partial.totals);
  assert.equal(adopted.totals.attempts,1);assert.equal(adopted.totals.hints,0);
  const newQuestion=structuredClone(updated.config);newQuestion.phases[0].items[0].question='Una pregunta nueva';
  await drafts.update(actor,updated.id,{title:updated.title,subjectId:f.subject,config:newQuestion,expectedRevision:updated.revision});
  await assert.rejects(restarted.adoptAssessmentRevision(actor,migrating.previewId),/contenido/);
 });
});

test('V4 preview closes a partial answer with exact weighted component points and keeps old response turns',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool,undefined,{workshopCount:0}),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  f.policy.allowAutomaticEvaluation=true;await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,f.policy);
  const config=structuredClone(f.config);config.evalMode='Automática';config.minConfidence=80;
  config.responsePolicy={version:2,maxAttemptsPerItem:2,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'};
  const item=config.phases[0].items[0];delete item.mathVerification;delete item.expectedSolution;
  item.question='Explica una decisión y dos datos del caso.';item.expectedSolution='Referencia privada que no se evalúa por comparación literal.';
  item.assessmentSpec={version:4,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
   {id:'decision',criterionId:'crit1',label:'Decisión',description:'Explica una decisión sustentada.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]},
   {id:'evidence',criterionId:'crit1',label:'Evidencia',description:'Relaciona los datos con la decisión.',kind:'EVIDENCE',rules:[],behavior:{},supportHints:[]}],
   rules:[],behavior:{},supportHints:[],componentScoring:{version:1,components:[
    {id:'decision_component',label:'Decisión',criterionId:'crit1',weightBps:7000,requirementIds:['decision'],levels:[
     {id:'none',achievementBps:0,label:'Pendiente',descriptor:'No hay evidencia suficiente para acreditar este componente.'},
     {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'La idea está iniciada, pero falta sustentarla con información del caso.'},
     {id:'full',achievementBps:10000,label:'Logrado',descriptor:'La decisión está clara y se apoya en los datos pertinentes del caso.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'},
    {id:'evidence_component',label:'Evidencia',criterionId:'crit1',weightBps:3000,requirementIds:['evidence'],levels:[
     {id:'none',achievementBps:0,label:'Pendiente',descriptor:'No se identifica evidencia que respalde la decisión.'},
     {id:'partial',achievementBps:5000,label:'Parcial',descriptor:'Menciona un dato, pero todavía no explica su relación con la decisión.'},
     {id:'full',achievementBps:10000,label:'Logrado',descriptor:'Conecta los datos del caso con la decisión y explica su relevancia.'}],defaultPartialLevelId:'partial',helpPenalty:'APPLY_POLICY'}]}};
  const drafts=new AuthoringDraftService(pool),draft=await drafts.create(actor,{title:'Calificación por componente',subjectId:f.subject,config,
    publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Automática'}});
  let providerCalls=0;
  const ports={dispatch:async request=>{providerCalls++;const input=JSON.parse(request.input.prompt),turn=input.studentTurns.at(-1).turn,text=input.studentTurns.at(-1).text;
   return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,
    requirements:[{id:'decision',status:'MET',evidence:[{turn,quote:text}]},{id:'evidence',status:'PARTIAL',gap:'CONNECTION',evidence:[{turn,quote:text}]}],
    components:[{id:'decision_component',levelId:'full',evidence:[{turn,quote:text}]},{id:'evidence_component',levelId:'partial',evidence:[{turn,quote:text}]}]})}};}};
  const preview=new AuthoringPreviewService(pool,{respond:async()=>({reply:'Pista de prueba',generatedBy:'teacher',sourceIds:[],referencedSources:[]}),reviewHelp:async()=>({approved:true,issues:[]})},ports);
  let state=await preview.startPreview(actor,draft.id,draft.revision,{purpose:'QA'});
  const answer=async(message,requestId)=>{state=await preview.executeTurn(actor,state.previewId,{intent:'SUBMIT_ANSWER',itemId:item.id,
    expectedRevision:state.currentItem.revision,studentMessage:message,requestId});return state;};
  state=await answer('La decisión responde al caso.');assert.equal(state.currentItem.status,'AWAITING_REVISION');
  state=await answer('La decisión se sostiene en el primer dato; falta explicar cómo se conecta el segundo.');
  assert.equal(state.currentItem.status,'CLOSED_ASSESSED');assert.equal(state.currentItem.componentScoring.score,'17');
  assert.equal(state.workshopScore.items[0].exactPoints,'17');assert.equal(state.workshopScore.publishedGradeExact,'4.25');
  assert.equal(state.totals.attempts,2);assert.equal(providerCalls,2);
  const persisted=(await pool.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2',[f.tenant,state.previewId])).rows[0].state;
  assert.equal(persisted.items[0].responses.length,2);assert.equal(persisted.items[0].verification.componentScoring.components[0].earnedPoints,'14');
 });
});

test('V3 specs activate a safe adaptive default and explicit preview adoption preserves prior evidence',async()=>{
 await withTestDb(async pool=>{
  const f=await seedGradingFixture(pool,undefined,{workshopCount:0}),actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  f.policy.allowAutomaticEvaluation=true;await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,f.policy);
  const config=structuredClone(f.config);config.evalMode='Automática';config.minConfidence=75;delete config.responsePolicy;
  config.knowledgeMode='AI_ONLY';config.knowledgeSourceIds=[];
  const item=config.phases[0].items[0];delete item.mathVerification;delete item.expectedSolution;
  item.question='¿A qué comunidad te gustaría ayudar y qué has observado?';
  item.scenario='En una universidad, varios estudiantes reportan una dificultad para encontrar información.';
  item.curriculum={...(item.curriculum||{}),criterionIds:['crit1']};
  item.assessmentSpec={version:3,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
   {id:'req_user',criterionId:'crit1',label:'Comunidad destinataria',description:'Identifica una comunidad y sustenta una necesidad con una observación.',kind:'CONTENT',rules:[],behavior:{},supportHints:[]}],
   rules:[],behavior:{},supportHints:[]};
  const drafts=new AuthoringDraftService(pool),draft=await drafts.create(actor,{title:'Caso textual, compatibilidad V3',subjectId:f.subject,config,
    publication:{targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:0,isGraded:false,evalMode:'Automática'}});
  const noop=await drafts.update(actor,draft.id,{title:draft.title,subjectId:f.subject,config:draft.config,publication:draft.publication,expectedRevision:draft.revision});
  assert.equal(noop.revision,draft.revision,'Un guardado idéntico no debe cambiar la revisión ni invalidar una prueba.');
  let dispatches=0;
  const ports={dispatch:async request=>{dispatches++;const input=JSON.parse(request.input.prompt),turn=input.studentTurns.at(-1);assert.ok(input.item.scenario.includes('varios estudiantes'));
   return {status:'COMPLETED',modelMetadata:{provider:'controlled-test'},output:{reply:JSON.stringify({relevance:'RELEVANT',confidence:99,
    requirements:[{id:'req_user',status:'PARTIAL',gap:'EVIDENCE',evidence:[{turn:turn.turn,quote:turn.text}]}]})}};}};
  const preview=new AuthoringPreviewService(pool,{respond:async()=>({reply:'¿Qué hecho observable respalda tu idea?',generatedBy:'teacher',sourceIds:[],referencedSources:[]}),reviewHelp:async()=>({approved:true,issues:[]})},ports);
  const started=await preview.startPreview(actor,draft.id,draft.revision);
  assert.equal(started.currentItem.scenario,item.scenario,'El caso se expone en el DTO para lectura separada.');
  assert.equal(started.responsePolicySource,'ASSESSMENT_SPEC_DEFAULT');
  assert.equal(started.currentItem.maxAttemptsPerItem,8);assert.equal(started.currentItem.maxHelpDeliveries,3);
  let state=await preview.executeTurn(actor,started.previewId,{intent:'SUBMIT_ANSWER',itemId:item.id,expectedRevision:started.currentItem.revision,
   studentMessage:'A la comunidad educativa de la Konrad Lorenz',requestId:'partial-context'});
  assert.equal(state.currentItem.diagnosis?.status,'PARTIAL',JSON.stringify(state.currentItem));assert.equal(state.currentItem.status,'AWAITING_REVISION');
  assert.ok(state.permittedIntents.includes('REQUEST_HELP'));assert.ok(state.permittedIntents.includes('SUBMIT_ANSWER'));
  const before={lastResponse:state.lastResponse,totals:state.totals,status:state.currentItem.status,points:state.currentItem.points,
   verification:state.currentItem.diagnosis,dispatches};
  const nextConfig=structuredClone(draft.config);nextConfig.responsePolicy={version:2,maxAttemptsPerItem:7,recommendHelpAfterAttempts:2,maxHelpDeliveries:2,
   afterHelpLimit:'REVIEW_AND_CONTINUE',evidenceMode:'CUMULATIVE'};
  const updated=await drafts.update(actor,draft.id,{title:draft.title,subjectId:f.subject,config:nextConfig,publication:draft.publication,expectedRevision:draft.revision});
  const resumed=await preview.resume(actor,draft.id);
  assert.equal(resumed.draftOutdated,true);assert.equal(resumed.lastResponse,before.lastResponse);
  const adopted=await preview.adoptAssessmentRevision(actor,started.previewId);
  assert.equal(adopted.draftRevision,updated.revision);assert.equal(adopted.responsePolicySource,'CONFIGURED');
  assert.equal(adopted.currentItem.maxAttemptsPerItem,7);assert.equal(adopted.lastResponse,before.lastResponse);
  assert.deepEqual(adopted.totals,before.totals);assert.equal(adopted.currentItem.status,before.status);
  assert.equal(adopted.currentItem.points,before.points);assert.deepEqual(adopted.currentItem.diagnosis,before.verification);
  assert.equal(dispatches,before.dispatches,'Adoptar reglas no vuelve a evaluar respuestas ni llama al LLM.');
 });
});
