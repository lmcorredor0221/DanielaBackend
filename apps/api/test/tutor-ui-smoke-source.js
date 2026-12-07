import { chromium } from '@playwright/test';
import assert from 'node:assert/strict';
const waitResponse=(page,predicate)=>{const pending=page.waitForResponse(predicate);pending.catch(()=>{});return pending;};

import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** Real SPA + disposable HTTP fixture. Authentication is setup; domain edits use visible UI. */
export async function runUiSmoke({apiUrl,fixture,tokens,request,pool,mockRequests,ltiRequests,ltiBaseUrl,createWorkshop,createQuestionHelpWorkshop,runEvaluation,setProviderMode,setEvaluationQuote,setLtiMode}) {
  const output=path.resolve(process.env.TUTOR_UI_EVIDENCE_DIR || fileURLToPath(new URL('../../../docs/plans/universidad-andina/2026-11-16/evidence/tutor-math-fix/',import.meta.url)))+path.sep;
  await mkdir(output,{recursive:true});
  const browser=await chromium.launch({headless:true}),observations=[],contexts=[],errorLists=[];
  async function user(role){
    const context=await browser.newContext({viewport:{width:1440,height:1000}});contexts.push(context);
    await context.addCookies([{name:'at',value:tokens[role],url:apiUrl,httpOnly:true,sameSite:'Lax'}]);
    await context.route('**/*',route=>{const url=new URL(route.request().url());return url.origin===apiUrl||['data:','blob:'].includes(url.protocol)?route.continue():route.abort('blockedbyclient');});
    const page=await context.newPage();page.setDefaultTimeout(10000);
    const calls=[],errors=[];errorLists.push(errors);page.on('response',r=>{if(r.url().includes('/api/'))calls.push({method:r.request().method(),path:new URL(r.url()).pathname,status:r.status()});});page.on('pageerror',err=>errors.push(err.message));
    const auth=waitResponse(page,r=>r.url().endsWith('/api/v1/auth/me'));
    await page.goto(apiUrl,{waitUntil:'domcontentloaded'});assert.equal((await auth).status(),200);
    await page.locator('#side').waitFor();return {page,calls,errors};
  }
  async function capture(name,page,extra={}){
    await page.screenshot({path:output+name+'.png',fullPage:true});
    observations.push({name,...extra,screenshot:name+'.png',text:(await page.locator('body').innerText()).slice(0,4500)});
  }
  const waitSave=page=>Promise.all([
    waitResponse(page,r=>r.request().method()==='PUT'&&r.url().endsWith(`/tutor/subjects/${fixture.subject}/config`)),
    waitResponse(page,r=>r.request().method()==='GET'&&r.url().endsWith(`/tutor/subjects/${fixture.subject}/config`))
  ]).then(async([saved,reloaded])=>{await reloaded.finished();return saved;});
  let admin;
  try {
    admin=await user('admin');const page=admin.page;
    await page.goto(apiUrl+'/#/admin/academic',{waitUntil:'domcontentloaded'});
    await page.locator('[data-act="tab"][data-tab="policy"]').click();
    const policyForm=page.getByTestId('assessment-policy-form');await policyForm.waitFor();
    const original=await policyForm.locator('[name="minConfidence"]').inputValue();
    for(const value of [original==='81'?'82':'81',original]) {
      await policyForm.locator('[name="minConfidence"]').fill(value);
      const saved=waitResponse(page,r=>r.request().method()==='PUT'&&r.url().endsWith('/settings/assessment-policy'));
      await page.getByTestId('assessment-policy-save').click();assert.equal((await saved).status(),200);
      await page.reload({waitUntil:'domcontentloaded'});await page.locator('[data-act="tab"][data-tab="policy"]').click();await policyForm.waitFor();
      assert.equal(await policyForm.locator('[name="minConfidence"]').inputValue(),value);
    }
    await capture('ui-admin-assessment-policy',page,{status:'PASS',checks:['Institutional policy edited with visible controls','New policy revision persists after reload'],api:admin.calls,pageErrors:admin.errors});
  } catch(error) {if(admin)await capture('ui-admin-failure',admin.page,{status:'FAIL',error:error.message,api:admin.calls,pageErrors:admin.errors});else observations.push({name:'admin',status:'FAIL',error:error.message});}
  if(admin)await admin.page.close();
  let teacher;
  try {
    teacher=await user('teacher');const page=teacher.page;
    await capture('ui-teacher-sections',page,{status:'OBSERVED_PORTAL',api:[...teacher.calls]});
    await page.locator('[data-go="docente/pedagogy"]').first().click();
    await page.locator('[data-act="tab"][data-tab="src"]').click();
    await page.locator('#ped-kmode').waitFor();
    assert.ok((await page.locator('body').innerText()).includes(fixture.subject));
    const select=page.locator(`[data-chg="pedSourceToggle"][data-id="${fixture.source}"]`);
    if(!await select.isChecked()){const saved=waitSave(page);await select.check();assert.equal((await saved).status(),200);}
    for(const mode of ['HYBRID','AI_ONLY','STRICT_DOCS']){
      const saved=waitSave(page);await page.locator('#ped-kmode').selectOption(mode);assert.equal((await saved).status(),200);
      const config=await request('teacher','GET',`/tutor/subjects/${fixture.subject}/config`);assert.equal(config.data.config.knowledgeMode,mode);
    }
    await page.locator('[data-act="pedAddRule"]').click();
    await page.locator('[role="dialog"] textarea[name="rule"]').fill('UI_REGLA_DOCENTE: pregunta por el denominador común antes de orientar.');
    const ruleSaved=waitSave(page);await page.locator('[role="dialog"] button[type="submit"]').click();assert.equal((await ruleSaved).status(),200);await page.locator('[role="dialog"]').waitFor({state:'hidden'});
    const persisted=await request('teacher','GET',`/tutor/subjects/${fixture.subject}/config`);assert.ok(persisted.data.config.tutorRules.some(r=>r.rule.includes('UI_REGLA_DOCENTE')));
    await capture('ui-teacher-config',page,{status:'PASS',checks:['Canonical subject loaded from API','HYBRID/AI_ONLY/STRICT_DOCS persisted through UI','Teacher rule persisted'],api:[...teacher.calls],pageErrors:teacher.errors});
    await page.locator('[data-go="docente/create"]').first().click();
    for(const [key,value] of [['title','UI Fracciones verificables'],['objective','Justificar la suma de fracciones con denominador común.']]){
      await page.locator(`[data-act="crEdit"][data-k="${key}"]`).click();await page.locator('[role="dialog"] [name="v"]').fill(value);await page.locator('[role="dialog"] button[type="submit"]').click();
    }
    await page.locator('[data-act="crEdit"][data-k="example"]').click();await page.locator('[role="dialog"] [name="a"]').fill('¿Cuánto es 1/2 + 1/3?');await page.locator('[role="dialog"] [name="b"]').fill('5/6');await page.locator('[role="dialog"] button[type="submit"]').click();
    await page.locator('[data-act="crStep"][data-k="proposal"]').first().click();
    await page.locator('[data-act="crItemReference"]').first().click();
    await page.locator('[role="dialog"] [name="expectedSolution"]').fill('5/6');await page.locator('[role="dialog"] [name="kind"]').selectOption('NUMERIC');await page.locator('[role="dialog"] [name="expectedExpression"]').fill('5/6');await page.locator('[role="dialog"] button[type="submit"]').click();
    await page.locator('[data-act="crStep"][data-k="publish"]').first().click();
    const draft=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith('/authoring/drafts'));
    await page.locator('[data-act="crPub"][data-m="draft"]').click();const draftResponse=await draft;assert.equal(draftResponse.status(),201);
    const submitted=draftResponse.request().postDataJSON();assert.equal(submitted.subjectId,fixture.subject);assert.equal(submitted.config.phases[0].items[0].mathVerification.expectedExpression,'5/6');
    await capture('ui-teacher-math-editor',page,{status:'PASS',checks:['Math reference edited via visible modal','Canonical subject draft persisted through real authoring API'],api:[...teacher.calls],pageErrors:teacher.errors});
  }catch(err){if(teacher)await capture('ui-teacher-failure',teacher.page,{status:'FAIL',error:err.message,api:teacher.calls,pageErrors:teacher.errors});else observations.push({name:'teacher',status:'FAIL',error:err.message});}
  let student;
  try{
    student=await user('student');const page=student.page;
    await page.locator('[data-go="estudiante/tutor"]').first().click();
    await page.locator(`[data-act="estTutorOpen"][data-id="${fixture.subject}"]`).waitFor();
    await capture('ui-student-tutors',page,{status:'PASS',checks:['Visible navigation reaches enrolled subject list'],api:[...student.calls]});
    await page.locator(`[data-act="estTutorOpen"][data-id="${fixture.subject}"]`).click();
    await page.locator('#sub-chat-inp').fill('¿Por qué las fracciones equivalentes representan la misma cantidad?');
    const callsBefore=mockRequests.length,chat=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith('/tutor/subject/chat'));
    await page.locator('[data-act="estTutorSend"]').click();const response=await chat;assert.equal(response.status(),200);const body=await response.json();assert.equal(body.generatedBy,'llm');assert.ok(mockRequests.length>callsBefore);assert.equal(response.request().postDataJSON().subjectId,fixture.subject);
    await page.locator('#sub-chat-log').getByText(/HTTP_TUTOR_FIXTURE/).last().waitFor();
    assert.ok(mockRequests.at(-1).body.messages[0].content.includes('UI_REGLA_DOCENTE'));
    await capture('ui-student-chat',page,{status:'PASS',checks:['Canonical metadata/mode rendered','Message sent through real tutor API + gateway + controlled HTTP provider','Teacher rule reaches runtime prompt'],api:student.calls,pageErrors:student.errors});
    const workshop=await createWorkshop('HYBRID');
    await page.goto(apiUrl+'/#/estudiante/workshop/'+workshop.assignmentId,{waitUntil:'domcontentloaded'});
    const responseInput=()=>page.locator('#ses-in, textarea[data-in="sesPartIn"]').first();
    await responseInput().waitFor();
    assert.ok((await page.locator('body').innerText()).includes('VERSION_UNO'));
    for(const [answer,expectedItem] of [['2/5',0],['5/6',1]]){
      await responseInput().fill(answer);
      const turn=waitResponse(page,r=>r.request().method()==='POST'&&r.url().endsWith('/sessions/'+workshop.sessionId+'/turn'));
      await page.locator('[data-act="sesSend"]').click();const result=await turn;assert.equal(result.status(),200);assert.equal((await result.json()).sessionStats.currentItemIndex,expectedItem);
    }
    await page.getByText(/ITEM_DOS/).first().waitFor();
    await page.reload({waitUntil:'domcontentloaded'});await responseInput().waitFor();
    const restored=await page.locator('body').innerText();assert.ok(restored.includes('ITEM_DOS'));assert.ok(restored.includes('5/6'));assert.ok(restored.includes('2/5'));
    await capture('ui-student-session-reload',page,{status:'PASS',checks:['Incorrect fraction does not advance','Correct fraction advances to item 2','Reload restores item 2 and real server history'],api:student.calls,pageErrors:student.errors});
  }catch(err){if(student)await capture('ui-student-failure',student.page,{status:'FAIL',error:err.message,api:student.calls,pageErrors:student.errors});else observations.push({name:'student',status:'FAIL',error:err.message});}
  try {
    const {runQuestionHelpUiSmoke}=await import('./question-help-ui-source.js');
    await runQuestionHelpUiSmoke({apiUrl,user,capture,request,pool,fixture,createWorkshop,createQuestionHelpWorkshop,runEvaluation,setProviderMode,setEvaluationQuote,ltiRequests,ltiBaseUrl,setLtiMode});
  } catch(error) {observations.push({name:'question-help-lifecycle',status:'FAIL',error:error.message});}
  try{
    const pageErrors=errorLists.flat();
    const report={status:observations.some(o=>o.status==='FAIL')||pageErrors.length?'FAIL':'PASS',scope:'Real Chromium UI and real local API/RAG/gateway against disposable fixture. Signed authentication cookies are setup; no App.store injection or seed identifiers. Provider HTTP response is controlled, not a live external model. Main student homepage/bootstrap is not certified.',pageErrors,observations};
    await writeFile(output+'ui-smoke.json',JSON.stringify(report,null,2));return {status:report.status,report:path.relative(process.cwd(),output+'ui-smoke.json'),pageErrors,checks:observations.map(o=>({name:o.name,status:o.status,error:o.error}))};
  }finally{for(const context of contexts)await context.close();await browser.close();}
}
