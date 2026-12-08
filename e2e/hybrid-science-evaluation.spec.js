import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import fs from 'node:fs';
import path from 'node:path';
import {test,expect} from '@playwright/test';
import {E2EHarness} from './fixtures/harness.js';
import {seedAuthoringPageContext} from './fixtures/authoring-page-context.js';
import {seedGradingFixture} from '../apps/api/test/helpers/grading-fixture.js';
import {signAccessToken} from '../apps/api/dist/security/tokens.js';
import {createSession} from '../apps/api/dist/security/sessions.js';
import {aiService} from '../apps/api/dist/services/ai.service.js';

// Data-driven replay of recorded real-provider output, never manufactured from expected labels.
// The shared E2E harness keeps all network traffic on loopback and all SQL in its disposable schema.
const evidenceDir=path.resolve(process.env.HYBRID_EVIDENCE_DIR||'test/fixtures/authoring');
const source=JSON.parse(fs.readFileSync(path.join(evidenceDir,process.env.HYBRID_EVIDENCE_DIR?'draft-snapshot.json':'trigonometry.json')));
const corpus=JSON.parse(fs.readFileSync(path.join(evidenceDir,process.env.HYBRID_EVIDENCE_DIR?'corpus.json':'hybrid-corpus.json')));
const recorded=JSON.parse(fs.readFileSync(path.join(evidenceDir,process.env.HYBRID_EVIDENCE_DIR?'eh03a.json':'hybrid-replay.json')));
const items=source.config.phases.flatMap(p=>p.items);

test.describe('Híbrida transversal: corpus grabado → API → DOM → persistencia',()=>{
 let harness,f,cookie;
 test.beforeAll(async()=>{
  harness=new E2EHarness();await harness.start();
  f=await seedGradingFixture(harness.pool,'eh_dom_'+Date.now().toString(36),{workshopCount:0});
  await seedTenantAiConfig(harness.pool, f.tenant,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:50000000,
   monthlyBudgetUsd:5000,dailyTokensPerUser:1000000,tokensPerMinute:1000000});
  const authSession=await createSession(harness.pool,{userId:f.teacher,tenantId:f.tenant,authMethod:'LOCAL',ipAddress:'127.0.0.1',userAgent:'Hybrid-science-E2E'});
  const token=await signAccessToken({sub:f.teacher,tid:f.tenant,role:'docente',email:f.teacher+'@fixture.invalid',sid:authSession.session.id});
  cookie={name:'at',value:token,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
 });
 test.afterAll(async()=>{if(harness)await harness.stop();});

 for(const entry of corpus.cases){
  test(entry.id+' · '+entry.expected,async({browser},testInfo)=>{
   test.setTimeout(45000);
   const original=recorded.results.find(r=>r.id===entry.id);
   expect(original?.requests?.some(r=>r.response?.output?.reply),'requires recorded provider output').toBe(true);
   let replayIndex=0,truncationInjected=false;
   const exchanges=original.requests.filter(r=>r.response?.output?.reply);
   harness.aiScriptedHandler=(_req,res,body)=>{
    const incoming=JSON.parse(body),prompt=JSON.parse(incoming.messages.find(m=>m.role==='user').content);
    if(entry.id==='q10-incorrect'&&!truncationInjected){
     truncationInjected=true;res.writeHead(200,{'Content-Type':'application/json'});
     res.end(JSON.stringify({choices:[{message:{content:'{"requirements":['},finish_reason:'length'}],usage:{prompt_tokens:10,completion_tokens:3,total_tokens:13}}));return;
    }
    const expectedExchange=exchanges[replayIndex++];
    if(!expectedExchange||prompt.studentTurns?.at(-1)?.text!==entry.answer){res.writeHead(422);res.end('{}');return;}
    res.writeHead(200,{'Content-Type':'application/json'});
    res.end(JSON.stringify({choices:[{message:{content:expectedExchange.response.output.reply},finish_reason:'stop'}],
     usage:{prompt_tokens:10,completion_tokens:10,total_tokens:20}}));
   };
   const config=structuredClone(source.config),item=structuredClone(items[entry.question-1]);
   // Independent first-attempt fixture. Mathematical content, demands and rubric remain untouched.
   config.phases=[{...source.config.phases.find(p=>p.items.some(q=>q.id===item.id)),items:[item]}];
   delete config.pedagogicalWelcome;delete config.pedagogicalReview;
   const draftId='eh_draft_'+entry.id,now=Date.now();
   await harness.pool.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,title,status,version,config,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,'DRAFT',7,$6,$7,$7)`,[draftId,f.tenant,f.teacher,f.subject,source.title,JSON.stringify(config),now]);
   const context=await browser.newContext();await context.addCookies([cookie]);const page=await context.newPage();
   const enter=async()=>{
    await page.goto(harness.webUrl+'/#/docente/create');
    await page.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await seedAuthoringPageContext(page,{sectionId:f.section,subjectId:f.subject,competencyId:f.competency});
    await page.evaluate(({config,draftId,title,sectionId})=>{
     Object.assign(window.App.S().creator,{cfg:config,title,draftId,revision:7,sectionId,step:'test',log:[],qi:0,done:null,
      previewError:null,sandbox:null,previewSession:null});window.App.refresh();
    },{config,draftId,title:source.title,sectionId:f.section});
   };
   try{
    await enter();
    const start=await page.request.post(harness.webUrl+`/api/v1/authoring/drafts/${draftId}/preview`,{data:{expectedRevision:7}});
    expect(start.status(),await start.text()).toBe(200);
    const preview=(await start.json()).preview;
    await page.locator('[data-act="crSbResume"]').click();
    await expect(page.getByTestId('preview-origin-tag')).toBeVisible();
    await page.locator('#cr-sbin').fill(entry.answer);
    let recoveredAfterTruncation=false;
    if(entry.id==='q10-incorrect'){
     const failedTurn=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith(`/previews/${preview.previewId}/turn`));
     await page.locator('[data-act="crSbSend"]').click();const failed=await failedTurn;
     expect(failed.status(),await failed.text()).toBe(503);
     expect(await failed.json()).toMatchObject({code:'AI_OUTPUT_TRUNCATED'});
     await expect(page.locator('#cr-sbin')).toHaveValue(entry.answer);
     const afterFailure=(await harness.pool.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2',[f.tenant,preview.previewId])).rows[0].state;
     expect(afterFailure.items[0].responses).toEqual([]);
     expect(afterFailure.totalAttempts).toBe(0);expect(afterFailure.totalHints).toBe(0);
     const failedLedger=await harness.pool.query("SELECT call_status,usage_source,input_tokens,output_tokens,estimated_cost_usd FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY created_at",[f.tenant,preview.previewId]);
     expect(failedLedger.rows).toHaveLength(1);
     expect(failedLedger.rows[0]).toMatchObject({call_status:'REJECTED_RESPONSE',usage_source:'PROVIDER_REPORTED',input_tokens:10,output_tokens:3});
     expect(Number(failedLedger.rows[0].estimated_cost_usd)).toBeGreaterThan(0);
     await expect.poll(()=>page.evaluate(()=>{const c=window.App.S().creator;return c.sandboxPendingOp||sessionStorage.getItem(['preview_turn_pending',window.App.S().session.tenantId,window.App.me('docente').id,c.draftId,c.previewSession?.previewId].join('_'));})).toBeFalsy();
     recoveredAfterTruncation=true;
    }
    const turnWait=page.waitForResponse(r=>r.request().method()==='POST'&&r.url().endsWith(`/previews/${preview.previewId}/turn`));
    await page.locator('[data-act="crSbSend"]').click();const response=await turnWait;
    expect(response.status(),await response.text()).toBe(200);
    const publicResult=await response.json();
    expect(JSON.stringify(publicResult)).not.toContain('referenceSolution');
    const saved=(await harness.pool.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2',[f.tenant,preview.previewId])).rows[0].state;
    const actual=saved.items[0].verification.status||saved.items[0].verification.diagnosis?.status;
    expect(saved.items[0].responses).toEqual([entry.answer]);
    expect(actual).toBe(original.actual); // infrastructure parity, separately from the fixed pedagogical oracle below
    expect(replayIndex).toBe(exchanges.length);
    await page.reload();await enter();await page.locator('[data-act="crSbResume"]').click();
    await expect(page.getByTestId('preview-origin-tag')).toBeVisible();
    const resumed=await page.evaluate(()=>window.App.S().creator.previewSession);
    expect(resumed.previewId).toBe(preview.previewId);
    const after=(await harness.pool.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2',[f.tenant,preview.previewId])).rows[0].state;
    expect(after.items[0].responses).toEqual([entry.answer]);
    expect(after.items[0].verification).toEqual(saved.items[0].verification);
    fs.writeFileSync(testInfo.outputPath(`e2e-${entry.id}.json`),JSON.stringify({caseId:entry.id,expected:entry.expected,actual,
     mode:'RECORDED_LLM_REPLAY',liveProviderInBrowser:false,isolatedDatabase:true,persistence:true,reload:true,
     recoveredAfterTruncation,attempts:after.totalAttempts,hints:after.totalHints,points:after.items[0].points,componentScoring:after.items[0].verification.componentScoring||null},null,2)+'\n');
    expect(actual,'frozen pedagogical oracle; never adjusted to recorded output').toBe(entry.expected);
   }finally{await context.close().catch(()=>{});}
  });
 }
});
