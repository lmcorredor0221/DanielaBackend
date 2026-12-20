import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../../..');
const draftService=fs.readFileSync(path.join(root,'apps/api/src/application/authoring/draft-service.ts'),'utf8');
const authoringRoutes=fs.readFileSync(path.join(root,'apps/api/src/routes/authoring.routes.ts'),'utf8');
const creator=fs.readFileSync(path.join(root,'mockup/js/views/docente/creator.js'),'utf8');
const components=fs.readFileSync(path.join(root,'mockup/css/components.css'),'utf8');

test('only explicit review refreshes pedagogy; approve and publish stay deterministic',()=>{
  const reviewStart=draftService.indexOf('async review('),approveStart=draftService.indexOf('async approve(',reviewStart),publishStart=draftService.indexOf('async publish(',approveStart),fromPublished=draftService.indexOf('async fromPublished(',publishStart);
  assert.ok(reviewStart>=0&&approveStart>reviewStart&&publishStart>approveStart&&fromPublished>publishStart);
  const review=draftService.slice(reviewStart,approveStart),approval=draftService.slice(approveStart,publishStart),publication=draftService.slice(publishStart,fromPublished);
  assert.match(review,/refreshPedagogicalReview/);
  assert.doesNotMatch(approval,/refreshPedagogicalReview|AiRuntime/);
  assert.doesNotMatch(publication,/refreshPedagogicalReview|AiRuntime/);
  assert.match(approval,/hasTrustedPedagogicalReview/);
  assert.match(publication,/hasTrustedPedagogicalReview/);
});

test('the UI calls the review endpoint only from the explicit review action',()=>{
  const start=creator.indexOf("App.act('crPub',async el=>{"),end=creator.indexOf("App.act('goWeights'",start);
  assert.ok(start>=0&&end>start);
  const action=creator.slice(start,end),approve=action.slice(action.indexOf("if(m==='approve')"),action.indexOf("if(m==='publish')")),publish=action.slice(action.indexOf("if(m==='publish')"));
  assert.match(action,/if\(m==='review'\|\|m==='reviewManual'\)[\s\S]*?\/review/);
  assert.match(action,/method:'TEACHER',teacherConfirmed:true/);
  assert.doesNotMatch(publish,/\/review/);
  assert.match(approve,/\/approve/);assert.match(publish,/\/publish/);
  assert.match(action,/setCreatorActionProgress\(/);
});

test('publication has a deterministic preparation endpoint and never routes it through the LLM review handler',()=>{
  assert.match(authoringRoutes,/path:'\/drafts\/:id\/prepare-publication'[\s\S]*?prepareForPublication/);
  const start=draftService.indexOf('async prepareForPublication('),end=draftService.indexOf('async approve(',start);
  assert.ok(start>=0&&end>start);
  const prepare=draftService.slice(start,end);
  assert.match(prepare,/prepared\(client,p,row\)/);
  assert.match(prepare,/DRAFT_PEDAGOGICAL_REVIEW_REQUIRED/);
  assert.doesNotMatch(prepare,/AiRuntime|refreshPedagogicalReview/);
  assert.match(creator,/prepare-publication/);
  assert.match(authoringRoutes,/publication-readiness'[\s\S]*?publicationReadiness/);
  assert.match(draftService,/contentHash:draft\.contentHash,status:draft\.status,publishedResult:draft\.publishedResult/);
});

test('the editor compares persisted and submitted content through the editable canonical projection',()=>{
  assert.match(draftService,/sameEditableDraftContent\(content,\{title:row\.title,subjectId:row\.subject_id,config:row\.config,publication:row\.publication\|\|\{\}\}\)/);
  assert.match(creator,/La revisión pedagógica está vigente\. Prepara la versión para comprobar los requisitos antes de aprobarla\./);
  assert.match(creator,/actionStage==='PREPARE'\?'Preparando…'/);
  assert.match(creator,/state\?\.state==='PUBLISHED'&&state\.publishedResult/);
});

test('warning toasts are announced as warnings and do not use the success icon',()=>{
  const ui=fs.readFileSync(path.join(root,'mockup/js/core/ui.js'),'utf8');
  assert.match(ui,/k==='err'\|\|k==='warn'\?'alert':'check'/);
  assert.match(ui,/k==='err'\|\|k==='warn'\?'assertive':'polite'/);
});

test('processing progress stays visible and accessible during each lifecycle action',()=>{
  assert.match(creator,/role="status" aria-live="polite"/);
  assert.match(creator,/aria-busy="true"/);
  assert.match(creator,/data-testid="creator-operation-progress"/);
  assert.match(creator,/setCreatorActionProgress\(shouldSave\?'SAVE'/);
  assert.match(creator,/setCreatorActionProgress\('REVIEW'/);
  assert.match(creator,/setCreatorActionProgress\(shouldSave\?'SAVE':m==='prepare'\?'PREPARE':m==='approve'\?'APPROVE'/);
  assert.match(components,/\.creator-operation-progress\{position:fixed/);
});
