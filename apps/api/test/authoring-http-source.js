import {welcomeFixtureContent} from './helpers/authoring-review-fixture.js';
import assert from 'node:assert/strict';

/** Uses the real authoring lifecycle in the existing isolated HTTP fixture. */
export function authoringHarness({request,fixture,pool}) {
  const publication=payload=>({targetSectionIds:payload.targetSectionIds||[fixture.section],dueDate:payload.dueDate??Date.now()+86400000,
    weight:payload.weight??100,isGraded:payload.isGraded??true,evalMode:payload.evalMode||'Híbrida',...(payload.minConfidence==null?{}:{minConfidence:payload.minConfidence})});
  const content=payload=>({subjectId:payload.subjectId||fixture.subject,title:payload.title,config:payload.config,publication:publication(payload)});
  const create=body=>request('teacher','POST','/authoring/drafts',body);
  const get=id=>request('teacher','GET',`/authoring/drafts/${id}`);
  const save=(draft,body)=>request('teacher','PUT',`/authoring/drafts/${draft.id}`,{...body,expectedRevision:draft.revision});
  const review=async draft=>{
    let saved;
    try { const content=await welcomeFixtureContent(pool,{tenantId:fixture.tenant,userId:fixture.teacher,role:'docente'},draft);
      saved=await save(draft,content);if(saved.status>=400)return saved;
    }catch{return request('teacher','POST',`/authoring/drafts/${draft.id}/review`,{expectedRevision:draft.revision});}
    return request('teacher','POST',`/authoring/drafts/${draft.id}/review`,{expectedRevision:saved.data.draft.revision});
  };
  const approve=draft=>request('teacher','POST',`/authoring/drafts/${draft.id}/approve`,{expectedRevision:draft.revision,contentHash:draft.contentHash});
  const publish=draft=>request('teacher','POST',`/authoring/drafts/${draft.id}/publish`,{expectedRevision:draft.revision});
  async function prepare(payload) {
    let saved;
    if(payload.workshopId) {
      const copy=await request('teacher','POST',`/authoring/workshops/${payload.workshopId}/drafts`,{});if(copy.status>=400)return copy;
      saved=await save(copy.data.draft,content(payload));
    } else saved=await create(content(payload));
    if(saved.status>=400)return saved;
    return review(saved.data.draft);
  }
  async function approveAndPublish(payload) {
    const reviewed=await prepare(payload);if(reviewed.status>=400)return reviewed;
    const approved=await approve(reviewed.data.draft);if(approved.status>=400)return approved;
    return publish(approved.data.draft);
  }
  return {content,publication,create,get,save,review,approve,publish,prepare,approveAndPublish};
}

export async function runAuthoringHttpTests({t,pool,fixture:f,request,payload,mockRequests}) {
  const h=authoringHarness({request,fixture:f,pool});
  const count=async table=>Number((await pool.query(`SELECT count(*) FROM ${table}`)).rows[0].count);
  const requireDraft=response=>{assert.ok([200,201].includes(response.status),JSON.stringify(response.data));assert.ok(response.data.draft);return response.data.draft;};
  await t.test('CT09: borrador parcial privado, revisión concurrente y aprobación exacta',async()=>{
    const calls=mockRequests.length;
    let draft=requireDraft(await h.create({subjectId:f.subject,title:'',config:{},publication:{}}));assert.equal(draft.status,'DRAFT');
    assert.equal((await request('student','GET',`/authoring/drafts/${draft.id}`)).status,403);
    assert.notEqual((await request('stranger','GET',`/authoring/drafts/${draft.id}`)).status,200);
    const versions=await count('workshop_versions');assert.ok((await h.publish(draft)).status>=400);assert.equal(await count('workshop_versions'),versions);
    const attempts=await Promise.all(['Primera edición','Segunda edición'].map(title=>h.save(draft,{...h.content(payload),title})));
    assert.deepEqual(attempts.map(x=>x.status).sort(),[200,409]);draft=attempts.find(x=>x.status===200).data.draft;
    draft=requireDraft(await h.review(draft));assert.equal(draft.status,'IN_REVIEW');assert.match(draft.contentHash,/^[a-f0-9]{64}$/);
    const spoof=await request('teacher','POST',`/authoring/drafts/${draft.id}/approve`,{expectedRevision:draft.revision,contentHash:'0'.repeat(64)});assert.ok(spoof.status>=400&&spoof.status<500);
    draft=requireDraft(await h.approve(draft));assert.equal(draft.status,'APPROVED');
    draft=requireDraft(await h.save(draft,{...h.content(payload),title:'Una edición invalida la aprobación anterior'}));assert.equal(draft.status,'DRAFT');assert.ok((await h.publish(draft)).status>=400);assert.equal(await count('workshop_versions'),versions);
    const reviewRequests=mockRequests.slice(calls);
    assert.ok(reviewRequests.length>0,'La revisión explícita debe evaluar el borrador mediante revisiones pedagógicas locales');
    assert.ok(reviewRequests.every(request=>request.body.messages.some(message=>message.role==='system'&&message.content.includes('Eres un revisor de coherencia'))),
      'La revisión manual no debe generar contenido: todas las solicitudes deben corresponder al revisor de coherencia');
  });
  await t.test('NM05 T13/T14: NONE se conserva y cambiar la política matemática invalida la aprobación',async()=>{
    const title='NM05 política matemática y aprobación';
    const config=structuredClone(payload.config),item=config.phases[0].items[0];
    item.mathVerificationPolicy={version:1,verificationMode:'NONE',normalizationMode:'LLM_ASSISTED'};
    let draft=requireDraft(await h.create({...h.content({...payload,title,config}),title}));
    assert.deepEqual(draft.config.phases[0].items[0].mathVerificationPolicy,item.mathVerificationPolicy);
    draft=requireDraft(await h.review(draft));const noneHash=draft.contentHash;
    draft=requireDraft(await h.approve(draft));assert.equal(draft.status,'APPROVED');
    const revisedConfig=structuredClone(draft.config);revisedConfig.phases[0].items[0].mathVerificationPolicy={
      version:1,verificationMode:'DETERMINISTIC',normalizationMode:'LLM_ASSISTED'};
    draft=requireDraft(await h.save(draft,{...h.content({...payload,title,config:revisedConfig}),title}));
    assert.equal(draft.status,'DRAFT');assert.equal(draft.contentHash,null);assert.equal(draft.approval,null);
    assert.deepEqual(draft.config.phases[0].items[0].mathVerificationPolicy,revisedConfig.phases[0].items[0].mathVerificationPolicy);
    draft=requireDraft(await h.review(draft));assert.notEqual(draft.contentHash,noneHash);
    draft=requireDraft(await h.approve(draft));
    const published=await h.publish(draft);assert.equal(published.status,200,JSON.stringify(published.data));
    const version=(await pool.query('SELECT config FROM workshop_versions WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3',
      [f.tenant,published.data.workshopId,published.data.publishedVersionNumber])).rows[0];
    assert.deepEqual(version.config.phases[0].items[0].mathVerificationPolicy,revisedConfig.phases[0].items[0].mathVerificationPolicy);
  });
  await t.test('CT09: publicación requiere aprobación persistida y es idempotente',async()=>{
    let draft=requireDraft(await h.prepare({...payload,title:'Publicación aprobada CT09',isGraded:false,weight:0}));
    const versionsBeforeApproval=await count('workshop_versions');
    const aliasBypass=await request('teacher','POST','/authoring/publish',{draftId:draft.id,expectedRevision:draft.revision});assert.equal(aliasBypass.status,409,JSON.stringify(aliasBypass.data));
    assert.equal(await count('workshop_versions'),versionsBeforeApproval);
    draft=requireDraft(await h.approve(draft));
    const versions=await count('workshop_versions'),results=await Promise.all([h.publish(draft),h.publish(draft)]);
    for(const response of results)assert.equal(response.status,200,JSON.stringify(response.data));assert.equal(results[0].data.workshopId,results[1].data.workshopId);assert.equal(await count('workshop_versions'),versions+1);
    const published=results[0].data,assignments=(await pool.query('SELECT id,weight,is_graded FROM workshop_assignments WHERE workshop_id=$1',[published.workshopId])).rows;assert.ok(assignments.length>0);assert.ok(assignments.every(x=>Number(x.weight)===0&&x.is_graded===false));
    const stored=requireDraft(await h.get(draft.id));assert.equal(stored.status,'PUBLISHED');assert.equal(stored.publishedResult.workshopId,published.workshopId);
    const bypass=await request('teacher','POST','/authoring/publish',payload);assert.ok(bypass.status>=400&&bypass.status<500);assert.equal(await count('workshop_versions'),versions+1);
    const oldVersion=(await pool.query('SELECT * FROM workshop_versions WHERE workshop_id=$1 AND version_number=1',[published.workshopId])).rows[0];
    const started=await request('student','POST','/tutor/sessions/start',{assignmentId:assignments[0].id});assert.equal(started.status,200,JSON.stringify(started.data));
    const copies=[];
    for(const title of ['Revisión nueva del taller publicado','Revisión simultánea obsoleta']) {
      let copy=requireDraft(await request('teacher','POST',`/authoring/workshops/${published.workshopId}/drafts`,{}));assert.notEqual(copy.id,draft.id);assert.equal(copy.sourceWorkshopId,published.workshopId);assert.equal(copy.basePublishedVersion,1);
      copy=requireDraft(await h.save(copy,{...h.content({...payload,isGraded:false,weight:0}),title}));copy=requireDraft(await h.review(copy));copies.push(requireDraft(await h.approve(copy)));
    }
    const next=await h.publish(copies[0]);assert.equal(next.status,200,JSON.stringify(next.data));assert.equal(next.data.workshopId,published.workshopId);assert.equal(next.data.publishedVersionNumber,2);
    const stale=await h.publish(copies[1]);assert.equal(stale.status,409,JSON.stringify(stale.data));assert.equal(await count('workshop_versions'),versions+2);
    assert.deepEqual((await pool.query('SELECT * FROM workshop_versions WHERE workshop_id=$1 AND version_number=1',[published.workshopId])).rows[0],oldVersion);
    assert.equal((await pool.query('SELECT workshop_version_number FROM learning_sessions WHERE id=$1',[started.data.sessionId])).rows[0].workshop_version_number,1);
    const peer=await request('peer','POST','/tutor/sessions/start',{assignmentId:assignments[0].id});assert.equal(peer.status,200,JSON.stringify(peer.data));assert.equal((await pool.query('SELECT workshop_version_number FROM learning_sessions WHERE id=$1',[peer.data.sessionId])).rows[0].workshop_version_number,2);
  });
  await t.test('CT09: cambios de fuente después de revisión invalidan su aprobación',async()=>{
    const source=(await pool.query('SELECT id,content FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index LIMIT 1',[f.tenant,f.source])).rows[0];assert.ok(source);
    const draft=requireDraft(await h.prepare({...payload,title:'Revisión de fuente CT09',config:{...payload.config,knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:[f.source]}}));
    try {
      await pool.query('UPDATE knowledge_chunks SET content=$2 WHERE id=$1',[source.id,source.content+' CONTEXTO_MODIFICADO_DESPUES_DE_REVISAR']);
      const rejected=await h.approve(draft);assert.ok(rejected.status>=400&&rejected.status<500,JSON.stringify(rejected.data));
      assert.notEqual(requireDraft(await h.get(draft.id)).status,'APPROVED');
    } finally {await pool.query('UPDATE knowledge_chunks SET content=$2 WHERE id=$1',[source.id,source.content]);}
  });
}
