import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { seedGradingFixture } from '../apps/api/test/helpers/grading-fixture.js';
import { saveControlledPedagogicalReview } from '../apps/api/test/helpers/controlled-authoring-review.js';
import { AuthoringDraftService } from '../apps/api/dist/application/authoring/draft-service.js';
import { AuthoringPreviewService } from '../apps/api/dist/application/authoring/preview.service.js';
import { PgAssessmentPolicyRepository } from '../apps/api/dist/infrastructure/pg/assessment-policy.repo.js';
import { resolveAssessmentPolicy, workshopLanguageInstruction, workshopMessage } from '@plataforma/contracts';
import { pedagogicalWelcomeFacts, pedagogicalWelcomeText, pedagogicalWelcomeSourceHash } from '@plataforma/domain';

const cases = {
  es: ['Ventas', 'A vendió 12 y B vendió 8.', '¿Quién vendió más? Justifica con los datos.', 'La elección', 'La comparación', 'A porque 12 supera a 8.', 'Compara las cantidades.', '¿Qué dato'],
  en: ['Sales', 'A sold 12 and B sold 8.', 'Who sold more? Use the data to explain.', 'The choice', 'The comparison', 'A because 12 exceeds 8.', 'Compare the quantities.', 'Which fact'],
  fr: ['Ventes', 'A a vendu 12 unités et B en a vendu 8.', 'Qui a vendu le plus ? Justifiez avec les données.', 'Le choix', 'La comparaison', 'A car 12 dépasse 8.', 'Comparez les quantités.', 'Quel fait'],
  pt: ['Vendas', 'A vendeu 12 e B vendeu 8.', 'Quem vendeu mais? Justifique com os dados.', 'A escolha', 'A comparação', 'A porque 12 é maior que 8.', 'Compare as quantidades.', 'Qual dado']
};

const hints={
  es:['Ya elegiste una opción.', 'Compara las dos cantidades en la misma unidad.', '¿Qué relación respalda tu elección?'],
  en:['You selected an option.', 'Compare both amounts using the same unit.', 'Which comparison supports your choice?'],
  fr:['Vous avez fait un choix.', 'Comparez les quantités dans la même unité.', 'Quelle comparaison justifie votre choix ?'],
  pt:['Você fez uma escolha.', 'Compare as quantidades na mesma unidade.', 'Qual comparação justifica sua escolha?']
};

async function publish(pool, f, language) {
  const [title,scenario,question,choice,support,solution,hint]=cases[language];
  const actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
  const snapshot=await new PgAssessmentPolicyRepository(pool).append(f.tenant,f.admin,0,{
    ...f.policy,allowAutomaticEvaluation:true,allowAutomaticPublication:true
  });
  const config=structuredClone(f.config);
  Object.assign(config,{language,evalMode:'Automática',minConfidence:75,hintGenerationMode:'DANIELA_AI',
    responsePolicy:{version:2,maxAttemptsPerItem:8,recommendHelpAfterAttempts:2,maxHelpDeliveries:3,evidenceMode:'CUMULATIVE'}});
  config.rubricCriteria[0].name=support;
  config.phases[0].name=title;
  const item=config.phases[0].items[0];
  delete item.mathVerification;
  Object.assign(item,{question,scenario,hints:[hint,choice,support],expectedSolution:solution+' PRIVATE_REFERENCE',
    assessmentSpec:{version:2,responseType:'OPEN_TEXT',evidencePolicy:'PARAPHRASE_ALLOWED',requirements:[
      {id:'choice',criterionId:'crit1',label:choice,description:choice+' A',kind:'CONTENT'},
      {id:'support',criterionId:'crit1',label:support,description:support+' 12 > 8',kind:'EVIDENCE'}
    ]}});
  const drafts=new AuthoringDraftService(pool);
  const draft=await drafts.create(actor,{subjectId:f.subject,title,config,publication:{
    targetSectionIds:[f.section],dueDate:Date.now()+86400000,weight:100,isGraded:true,evalMode:'Automática'}});
  const normalized=structuredClone(draft.config);
  expect(normalized.language).toBe(language);
  const policy=resolveAssessmentPolicy(snapshot,normalized.assessmentPolicyOverride).policy;
  const facts=pedagogicalWelcomeFacts(title,normalized,policy);
  normalized.pedagogicalWelcome={schemaVersion:2,sourceHash:pedagogicalWelcomeSourceHash(title,normalized,policy),
    opening:hint,text:pedagogicalWelcomeText(hint,facts),publicRules:facts.publicRules,
    generatedAt:Date.now(),provider:'fixture',model:'fixture',promptVersion:'fixture',inputTokens:0,outputTokens:0};
  const ready=await drafts.update(actor,draft.id,{title,subjectId:f.subject,config:normalized,
    publication:draft.publication,expectedRevision:draft.revision});
  const preview=new AuthoringPreviewService(pool);
  const start=await preview.startPreview(actor,ready.id,ready.revision);
  const clarification=await preview.executeTurn(actor,start.previewId,{intent:'CLARIFY_STATEMENT',
    itemId:item.id,expectedRevision:start.currentItem.revision,requestId:'clarify-preview'});
  expect(clarification.totals).toEqual({attempts:0,hints:0});
  const {reviewed}=await saveControlledPedagogicalReview(drafts,actor,ready);
  expect(reviewed.config.language).toBe(language);
  const approved=await drafts.approve(actor,draft.id,reviewed.revision,reviewed.contentHash);
  const published=await drafts.publish(actor,draft.id,approved.revision);
  return {assignmentId:published.assignments[0].id,previewText:clarification.conversation.at(-1).text};
}

// The fixture only extracts evidence. The server owns the diagnosis, learner feedback and grade.
function extract(body, language, solution, prompts) {
  const {messages}=JSON.parse(body);
  const data=JSON.parse(messages.find(m=>m.role==='user').content);
  const system=messages.find(m=>m.role==='system').content;
  if(data.requestHint){
    prompts.push({system,answer:'hint',question:data.question,progress:data.verifiedFeedback});
    const [acknowledgement,orientation,question]=hints[language];
    return {acknowledgement,orientation,question,sourceIds:[]};
  }
  if(data.proposedHint){
    prompts.push({system,answer:'review',question:data.question,proposed:data.proposedHint});
    return {approved:true,issues:[]};
  }
  const last=data.evidenceSegments.at(-1);
  prompts.push({system,answer:last.text,question:data.item.question});
  const complete=last.text===solution;
  return {relevance:'RELEVANT',confidence:98,requirements:[
    {id:'choice',status:'MET',gap:'NONE',evidence:[{segmentId:last.id}]},
    {id:'support',status:complete?'MET':'MISSING',gap:complete?'NONE':'EVIDENCE',evidence:complete?[{segmentId:last.id}]:[]}
  ]};
}

test.describe('R9 · Evaluación automática multilingüe',()=>{
  let harness;
  test.beforeAll(async()=>{harness=new E2EHarness();await harness.start();});
  test.afterAll(async()=>{await harness.stop();});

  for(const [language,copy] of Object.entries(cases))for(const assisted of [false,true])
  test('Taller publicado, respuesta parcial, corrección y nota · '+language+(assisted?' con pista':' sin pista'),async({page})=>{
    const f=await seedGradingFixture(harness.pool,undefined,{workshopCount:0});
    await seedTenantAiConfig(harness.pool,f.tenant,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,monthlyBudgetUsd:5000});
    const {assignmentId,previewText}=await publish(harness.pool,f,language);
    const token=await harness.createSessionToken({tenantId:f.tenant,userId:f.student,email:f.student+'@fixture.invalid',role:'estudiante'});
    await page.context().addCookies([{name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'}]);
    const [, ,question,choice,support,solution,,cue]=copy;
    const prompts=[],errors=[];
    harness.setAiHandler((_req,res,body)=>{
      try {
        const extraction=extract(body,language,solution,prompts);
        res.writeHead(200,{'Content-Type':'application/json'});
        res.end(JSON.stringify({id:'local-extraction',choices:[{message:{role:'assistant',content:JSON.stringify(extraction)},finish_reason:'stop'}]}));
      }catch(error){errors.push(error.message);res.writeHead(400);res.end();}
    });
    try{
      await page.goto(harness.webUrl+'/#/login');
      await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
      const started=page.waitForResponse(r=>r.url().endsWith('/tutor/sessions/start')&&r.request().method()==='POST');
      await page.goto(harness.webUrl+'/#/estudiante/workshop/'+assignmentId);
      const start=await started;
      expect(start.status(),await start.text()).toBe(200);
      expect(await start.text()).not.toContain('PRIVATE_REFERENCE');
      const {sessionId}=await start.json();
      expect(sessionId).toBeTruthy();
      // The client can render a compound question in two separate answer cards.
      for(const part of question.split(/(?<=\?)\s+/))await expect(page.locator('#view')).toContainText(part);
      const freeText=page.locator('[data-act="sesSetAnsMode"][data-m="free"]');
      if(await freeText.isVisible())await freeText.click();
      const clarification=page.waitForResponse(r=>r.url().endsWith('/sessions/'+sessionId+'/turn')&&r.request().method()==='POST');
      await page.locator('[data-act="sesClarify"]').click();
      const explanation=await clarification;
      expect(explanation.status(),await explanation.text()).toBe(200);
      const {reply}=await explanation.json();
      expect(reply).toBe(previewText);
      expect(reply).toContain({es:'Vamos por partes',en:'Let’s take it step by step',fr:'Avançons étape par étape',pt:'Vamos por partes'}[language]);
      expect(reply).toContain(choice);
      expect(reply).not.toContain(solution);
      await expect(page.locator('#view')).toContainText(reply);
      const send=async text=>{
        await page.locator('#ses-in').fill(text);
        const result=page.waitForResponse(r=>r.url().endsWith('/sessions/'+sessionId+'/turn')&&r.request().method()==='POST');
        await page.locator('[data-act="sesSend"]').click();
        const response=await result;
        expect(errors).toEqual([]);
        expect(response.status(),await response.text()).toBe(200);
        expect(await response.text()).not.toContain('PRIVATE_REFERENCE');
        return response.json();
      };
      const partial=await send('A');
      expect(partial.completed).not.toBe(true);
      expect(partial.reply).toContain(workshopMessage(language,'partialPrefix'));
      expect(partial.reply).toContain(choice);
      expect(partial.reply).toContain(support);
      expect(partial.reply).toContain(cue);
      expect(partial.reply).not.toContain(solution);
      await expect(page.locator('#view')).toContainText(cue);
      if(assisted){
        const help=page.waitForResponse(r=>r.url().endsWith('/sessions/'+sessionId+'/turn')&&r.request().method()==='POST');
        await page.locator('[data-act="sesHint"]').click();
        const delivered=await help;
        expect(errors).toEqual([]);
        expect(delivered.status(),await delivered.text()).toBe(200);
        const {reply}=await delivered.json();
        expect(reply).not.toContain(solution);
        for(const part of hints[language]){
          expect(reply).toContain(part);
          await expect(page.locator('#view')).toContainText(part);
        }
        expect(prompts[1].progress.status).toBe('PARTIAL');
        expect(prompts[2].proposed).toBe(reply);
      }
      const final=await send(solution);
      expect(final.completed||final.sessionStats?.status==='COMPLETED').toBe(true);
      expect(final.reply).toContain(workshopMessage(language,'correctFeedback'));
      expect(final.sessionStats.totalHints).toBe(assisted?1:0);
      expect(final.sessionStats.totalAttempts).toBe(2);
      expect(prompts.map(p=>p.answer)).toEqual(assisted?['A','hint','review',solution]:['A',solution]);
      for(const prompt of prompts){
        expect(prompt.system).toContain(workshopLanguageInstruction(language));
        expect(prompt.question).toBe(question);
      }
      const params=[f.tenant,sessionId];
      const evidence=(await harness.pool.query('SELECT verification FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY created_at',params)).rows;
      expect(evidence.map(row=>row.verification.status)).toEqual(['PARTIAL','CORRECT']);
      expect(evidence.map(row=>row.verification.diagnosis.feedback)).toEqual([partial.reply,final.reply]);
      const [event]=(await harness.pool.query("SELECT id,payload FROM outbox_events WHERE tenant_id=$1 AND payload->>'sessionId'=$2 AND event_type='evaluate_evidence' AND payload->>'evidenceId' IS NULL",params)).rows;
      expect(event).toBeTruthy();
      const {executeJob}=await import('../apps/api/dist/jobs/handlers.js');
      const job=await executeJob('evaluate_evidence',{...event.payload,tenantId:f.tenant,eventId:event.id});
      expect(job.success,JSON.stringify(job)).toBe(true);
      const [grade]=(await harness.pool.query('SELECT status,decision,final_score,ai_rationale FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2',params)).rows;
      expect(grade).toMatchObject({status:'PUBLISHED',decision:'AUTO_APPROVED',ai_rationale:workshopMessage(language,'scoringApproved')});
      const expectedGrade=assisted?4:5;
      expect(Number(grade.final_score)).toBe(expectedGrade);
      const {grades}=await page.evaluate(()=>window.App.api.get('/api/v1/evaluator/my-grades'));
      expect(Number(grades.find(g=>g.assignmentId===assignmentId)?.finalScore)).toBe(expectedGrade);
    } finally {harness.resetAiHandler();}
  });
});
