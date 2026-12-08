import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';
import { User } from '@plataforma/domain';

test('T052 - Autoría persistente y publicación transaccional', async () => {
  const pool = getDbPool();
  const userRepo = new PgUserRepository(pool);
  const now = Date.now();
  const tenantId = 'inst_andina';

  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
     VALUES ($1, 'andina-test', 'Andina test', 'andina.test', 'ACTIVE', $2, $2)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId, now]
  );

  // 1. Sembrar Usuarios Docentes
  const teacher1 = new User(
    'usr_doc_aut_1',
    tenantId,
    'prof_aut_1@andina.edu',
    'Profesor Titular',
    'docente',
    'local',
    'ACTIVE',
    now
  );
  const teacher2 = new User(
    'usr_doc_aut_2',
    tenantId,
    'prof_aut_2@andina.edu',
    'Profesor Ajeno',
    'docente',
    'local',
    'ACTIVE',
    now
  );
  await userRepo.save(teacher1);
  await userRepo.save(teacher2);

  // 2. Sembrar Facultad, Periodo, Materia y Secciones
  const facultyId = 'fac_aut_general';
  await pool.query(
    `INSERT INTO faculties (id, tenant_id, name, code)
     VALUES ($1, $2, 'Facultad de Ciencias', 'FC')
     ON CONFLICT (id) DO NOTHING;`,
    [facultyId, tenantId]
  );

  const periodId = 'per_aut_2026_1';
  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ($1, $2, '2026-1', TRUE, $3, $4)
     ON CONFLICT (id) DO NOTHING;`,
    [periodId, tenantId, now - 100000, now + 10000000]
  );

  const subjectId = 'sub_mat_aut_52';
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ($1, $2, $3, 'AUT52', 'Matemáticas Autoría', 4)
     ON CONFLICT (id) DO NOTHING;`,
    [subjectId, tenantId, facultyId]
  );

  const competencyId='cmp_aut_52',sourceId='src_aut_52';
  await pool.query('INSERT INTO competencies (id,tenant_id,subject_id,name,description) VALUES ($1,$2,$3,$4,$5) ON CONFLICT (id) DO NOTHING',[competencyId,tenantId,subjectId,'Modelar relaciones algebraicas','Representar y justificar relaciones entre variables.']);
  const tutorProfile = await pool.query('SELECT id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default',[tenantId,subjectId]);
  assert.ok(tutorProfile.rows[0]?.id, 'La asignatura debe tener su perfil tutor predeterminado');
  await pool.query("INSERT INTO knowledge_sources (id,tenant_id,subject_id,tutor_profile_id,title,type,reference,verified) VALUES ($1,$2,$3,$4,$5,'Guía',$6,TRUE) ON CONFLICT (id) DO NOTHING",[sourceId,tenantId,subjectId,tutorProfile.rows[0].id,'Guía de matrices','Documento autorizado de prueba']);

  const section1Id = 'sec_aut_52_t1';
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G1', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [section1Id, tenantId, subjectId, periodId, teacher1.id]
  );

  const section2Id = 'sec_aut_52_t2';
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ($1, $2, $3, 'G2', $4, '[]', $5)
     ON CONFLICT (id) DO NOTHING;`,
    [section2Id, tenantId, subjectId, periodId, teacher2.id]
  );

  // 3. Generar JWTs
  const tokenTeacher1 = await issueTestAccessToken(pool, {
    sub: teacher1.id,
    tid: tenantId,
    role: 'docente',
    email: teacher1.email
  });
  const tokenTeacher2 = await issueTestAccessToken(pool, {
    sub: teacher2.id,
    tid: tenantId,
    role: 'docente',
    email: teacher2.email
  });

  // 4. Iniciar servidor http efímero
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    let draftId;

    // =========================================================================
    // Paso 1: una consulta de ayuda explica el campo, pero no crea una revisión.
    // =========================================================================
    const draftsBeforeHelp = Number((await pool.query('SELECT count(*) FROM workshop_drafts WHERE tenant_id=$1 AND teacher_id=$2', [tenantId, teacher1.id])).rows[0].count);
    const resTurn1 = await fetch(`${baseUrl}/api/v1/authoring/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenTeacher1}`
      },
      body: JSON.stringify({
        subjectId,
        questionId: 'objective',
        action: 'EXPLAIN',
        message: 'No entiendo qué se espera.'
      })
    });
    assert.equal(resTurn1.status, 200, 'La ayuda de autoría debe responder 200');
    const dataTurn1 = await resTurn1.json();
    assert.equal(dataTurn1.success, true);
    assert.equal(dataTurn1.source, 'catalog');
    assert.deepEqual(dataTurn1.appliedPatch, {});
    assert.equal(dataTurn1.transition, 'STAY');
    assert.equal(dataTurn1.draftId, undefined, 'la ayuda no devuelve un borrador creado');

    // Verificar en BD que la consulta no escribió un borrador.
    const draftDbRes = await pool.query(
      'SELECT count(*) FROM workshop_drafts WHERE tenant_id = $1 AND teacher_id = $2;',
      [tenantId, teacher1.id]
    );
    assert.equal(Number(draftDbRes.rows[0].count), draftsBeforeHelp, 'preguntar no persiste contenido');

    // Crear el borrador mediante la operación explícita de guardado.
    const createDraft = await fetch(`${baseUrl}/api/v1/authoring/drafts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenTeacher1}` },
      body: JSON.stringify({ subjectId, title: 'Taller de álgebra de matrices', config: { creationMode: 'MANUAL' }, publication: {} })
    });
    assert.equal(createDraft.status, 201);
    draftId = (await createDraft.json()).draftId;
    assert.ok(draftId);
    const savedDbRes = await pool.query('SELECT teacher_id,version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2', [tenantId, draftId]);
    assert.equal(savedDbRes.rows[0].teacher_id, teacher1.id);
    assert.equal(savedDbRes.rows[0].version, 1);

    // =========================================================================
    // Paso 2: Docente 2 intenta leer borrador ajeno => 404 (ocultamiento)
    // =========================================================================
    const resGetOther = await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`, {
      headers: { Authorization: `Bearer ${tokenTeacher2}` }
    });
    assert.equal(resGetOther.status, 404, 'Borrador ajeno debe responder 404');

    // Docente 2 intenta turnear sobre el borrador ajeno => 404
    const resTurnOther = await fetch(`${baseUrl}/api/v1/authoring/turn`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${tokenTeacher2}`
      },
      body: JSON.stringify({
        draftId,
        subjectId,
        questionId: 'objective',
        action: 'EXPLAIN',
        message: 'Modificación no autorizada'
      })
    });
    assert.equal(resTurnOther.status, 404, 'No debe permitir editar borrador ajeno (404)');

    // =========================================================================
    // Paso 3: Docente 1 consulta sus borradores => incluye draftId
    // =========================================================================
    const resGetOwn = await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`, {
      headers: { Authorization: `Bearer ${tokenTeacher1}` }
    });
    assert.equal(resGetOwn.status, 200, 'Docente titular puede consultar su borrador');
    const dataOwn = await resGetOwn.json();
    assert.equal(dataOwn.draft.id, draftId);
    assert.equal(dataOwn.draft.progress.nextQuestionId,'objective','reabrir debe proponer la primera pregunta incompleta');

    // La respuesta aceptada actualiza una única revisión con referencias curriculares reales.
    const updateResponse=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:dataOwn.draft.revision,title:dataOwn.draft.title,subjectId,config:{creationMode:'MANUAL',objective:'Modelar una relación algebraica y justificar qué representa cada variable.',competencyIds:[competencyId],compIds:[competencyId],knowledgeSourceIds:[sourceId]},publication:{}})
    });
    assert.equal(updateResponse.status,200,'respuesta docente aceptada debe guardarse');
    const updatedDraft=(await updateResponse.json()).draft;
    assert.equal(updatedDraft.revision,2);
    assert.equal(updatedDraft.status,'DRAFT');
    assert.equal(updatedDraft.contentHash,null);
    assert.equal(updatedDraft.approval,null);
    const updatedGet=await (await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{headers:{Authorization:`Bearer ${tokenTeacher1}`}})).json();
    assert.equal(updatedGet.draft.progress.nextQuestionId,'prereq');
    assert.equal(updatedDraft.config.creationMode,'MANUAL','la respuesta conserva otros campos del borrador');
    assert.equal(updatedDraft.config.objective,'Modelar una relación algebraica y justificar qué representa cada variable.');
    assert.deepEqual(updatedDraft.contextSnapshot.curriculum.competencies.map(row=>row.id),[competencyId]);
    assert.deepEqual(updatedDraft.contextSnapshot.sources.map(row=>row.id),[sourceId]);

    // La ruta HTTP reanuda la misma operación y mantiene la autorización por docente.
    // La etapa sintética permite probar el transporte/cola sin invocar un proveedor real.
    const generationRequest=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}/generate`,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({scope:'HINTS',instruction:'Checkpoint de prueba de recuperación',expectedRevision:updatedDraft.revision,idempotencyKey:`http-resume-${Date.now()}`})
    });
    assert.equal(generationRequest.status,202);
    const queuedOperation=(await generationRequest.json()).operation;
    const operationRepo=new PgAuthoringOperationRepository(pool);
    const requestSnapshot=await operationRepo.getRequestSnapshot(tenantId,queuedOperation.id);
    assert.ok(requestSnapshot?.effectiveProvider&&requestSnapshot?.effectiveModel);
    await operationRepo.recordCheckpoint(tenantId,queuedOperation.id,{stage_HINTS_question:{stage:'HINTS',unit:'question',
      output:{hints:['Pregunta guía de prueba']},finishReason:'stop',promptHash:'b'.repeat(64),
      provider:requestSnapshot.effectiveProvider,model:requestSnapshot.effectiveModel}});
    assert.equal(await operationRepo.updateIfPending({...queuedOperation,status:'FAILED',stage:'HINTS',errorMessage:'Fallo controlado HTTP',
      progress:{stage:'HINTS',recoverable:true,resumeAvailable:true,artifactState:'NO_COMPLETE_CANDIDATE'}}),true);
    const resumeUrl=`${baseUrl}/api/v1/authoring/drafts/${draftId}/generation/${queuedOperation.id}/resume`;
    const forbiddenResume=await fetch(resumeUrl,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher2}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision})});
    assert.equal(forbiddenResume.status,404,'otro docente no debe ver ni reanudar una operación ajena');
    const resumeResponse=await fetch(resumeUrl,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision})});
    assert.equal(resumeResponse.status,202);
    const resumedOperation=(await resumeResponse.json()).operation;
    assert.equal(resumedOperation.id,queuedOperation.id);
    assert.equal(resumedOperation.status,'PENDING');
    const repeatedResume=await fetch(resumeUrl,{method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision})});
    assert.equal(repeatedResume.status,202);
    assert.equal((await repeatedResume.json()).operation.id,queuedOperation.id,'el reintento HTTP no crea una operación duplicada');
    const recoveryEvents=await pool.query(`SELECT count(*)::int AS n FROM outbox_events WHERE tenant_id=$1 AND event_type='authoring_generation' AND payload->>'operationId'=$2`,
      [tenantId,queuedOperation.id]);
    assert.equal(recoveryEvents.rows[0].n,2,'la ruta añade exactamente una entrega de reanudación');
    const cancelResume=await fetch(`${baseUrl}/api/v1/authoring/operations/${queuedOperation.id}/cancel`,{
      method:'POST',headers:{Authorization:`Bearer ${tokenTeacher1}`}});
    assert.equal(cancelResume.status,200,'el trabajo sintético queda cancelado al terminar la prueba');

    // Una pestaña antigua no puede reemplazar la revisión actual.
    const staleUpdate=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:1,title:'Respuesta obsoleta',subjectId,config:{creationMode:'MANUAL',objective:'Texto antiguo'},publication:{}})
    });
    assert.equal(staleUpdate.status,409);
    const forgedSourceUpdate=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision,title:updatedDraft.title,subjectId,config:{creationMode:'MANUAL',objective:updatedDraft.config.objective,competencyIds:[competencyId],compIds:[competencyId],knowledgeSourceIds:['source_from_another_subject']},publication:{}})
    });
    assert.equal(forgedSourceUpdate.status,422,'una referencia inválida dentro de un borrador propio debe reportarse como validación accionable');
    const forgedSourceBody=await forgedSourceUpdate.json();
    assert.equal(forgedSourceBody.code,'DRAFT_REFERENCE_INVALID');
    assert.equal(forgedSourceBody.issues[0].path,'config.knowledgeSourceIds');
    const afterRejectedSource=(await (await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{headers:{Authorization:`Bearer ${tokenTeacher1}`}})).json()).draft;
    assert.equal(afterRejectedSource.revision,updatedDraft.revision,'el rechazo de una fuente no crea una revisión');
    assert.deepEqual(afterRejectedSource.config.knowledgeSourceIds,[sourceId]);
    await pool.query(`UPDATE knowledge_source_bindings SET use_purpose='PRIVATE_REFERENCE'
      WHERE tenant_id=$1 AND subject_id=$2 AND draft_id=$3 AND source_id=$4 AND binding_type='REFERENCE'`,[tenantId,subjectId,draftId,sourceId]);
    const privateSourceUpdate=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision,title:updatedDraft.title,subjectId,config:{...updatedDraft.config,knowledgeSourceRoles:{[sourceId]:'COURSE_CONTENT'}},publication:updatedDraft.publication})
    });
    assert.equal(privateSourceUpdate.status,422,'Una fuente privada no se puede reclasificar como contenido visible al estudiante.');
    assert.equal((await privateSourceUpdate.json()).code,'DRAFT_REFERENCE_INVALID');
    await pool.query(`UPDATE knowledge_source_bindings SET use_purpose='COURSE_CONTENT'
      WHERE tenant_id=$1 AND subject_id=$2 AND draft_id=$3 AND source_id=$4 AND binding_type='REFERENCE'`,[tenantId,subjectId,draftId,sourceId]);
    const invalidCompetencyUpdate=await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{
      method:'PUT',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({expectedRevision:updatedDraft.revision,title:updatedDraft.title,subjectId,config:{creationMode:'MANUAL',objective:updatedDraft.config.objective,competencyIds:['competencia_eliminada'],compIds:['competencia_eliminada'],knowledgeSourceIds:[sourceId]},publication:{}})
    });
    assert.equal(invalidCompetencyUpdate.status,422);
    const invalidCompetencyBody=await invalidCompetencyUpdate.json();
    assert.equal(invalidCompetencyBody.code,'DRAFT_REFERENCE_INVALID');
    assert.equal(invalidCompetencyBody.issues[0].path,'config.competencyIds');
    const afterRejectedCompetency=(await (await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{headers:{Authorization:`Bearer ${tokenTeacher1}`}})).json()).draft;
    assert.equal(afterRejectedCompetency.revision,updatedDraft.revision,'una competencia obsoleta no debe borrar el borrador ni avanzar su revisión');
    const beforeHelp={revision:updatedDraft.revision,status:updatedDraft.status,contentHash:updatedDraft.contentHash,approval:updatedDraft.approval};
    const contextualHelp=await fetch(`${baseUrl}/api/v1/authoring/turn`,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({draftId,expectedRevision:updatedDraft.revision,subjectId,questionId:'prereq',action:'EXPLAIN',message:'No entiendo qué se espera.'})
    });
    assert.equal(contextualHelp.status,200);
    const afterHelp=(await (await fetch(`${baseUrl}/api/v1/authoring/drafts/${draftId}`,{headers:{Authorization:`Bearer ${tokenTeacher1}`}})).json()).draft;
    assert.deepEqual({revision:afterHelp.revision,status:afterHelp.status,contentHash:afterHelp.contentHash,approval:afterHelp.approval},beforeHelp,'la ayuda no cambia revisión ni aprobación');
    assert.equal(afterHelp.config.objective,updatedDraft.config.objective,'la ayuda conserva el contenido aceptado');

    const resListDrafts = await fetch(`${baseUrl}/api/v1/authoring/drafts`, {
      headers: { Authorization: `Bearer ${tokenTeacher1}` }
    });
    assert.equal(resListDrafts.status, 200);
    const dataList = await resListDrafts.json();
    assert.ok(dataList.drafts.some((d) => d.id === draftId));

    const otherSubjectId='sub_fis_aut_52',otherSectionId='sec_aut_52_t1_fis';
    await pool.query(`INSERT INTO subjects (id,tenant_id,faculty_id,code,name,credits)
      VALUES ($1,$2,$3,'AUT52F','Física de autoría',4) ON CONFLICT (id) DO NOTHING`,[otherSubjectId,tenantId,facultyId]);
    await pool.query(`INSERT INTO class_sections (id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
      VALUES ($1,$2,$3,'G1',$4,'[]',$5) ON CONFLICT (id) DO NOTHING`,[otherSectionId,tenantId,otherSubjectId,periodId,teacher1.id]);
    const otherDraftResponse=await fetch(`${baseUrl}/api/v1/authoring/drafts`,{
      method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${tokenTeacher1}`},
      body:JSON.stringify({subjectId:otherSubjectId,title:'Borrador de física',config:{creationMode:'MANUAL'},publication:{}})
    });
    assert.equal(otherDraftResponse.status,201,'el docente tiene acceso al segundo contexto de materia');
    const otherDraftId=(await otherDraftResponse.json()).draftId;
    const filteredDraftResponse=await fetch(`${baseUrl}/api/v1/authoring/drafts?subjectId=${encodeURIComponent(subjectId)}`,{
      headers:{Authorization:`Bearer ${tokenTeacher1}`}
    });
    assert.equal(filteredDraftResponse.status,200);
    const filteredDrafts=(await filteredDraftResponse.json()).drafts;
    assert.ok(filteredDrafts.some(draft=>draft.id===draftId),'el filtro conserva los borradores de la asignatura solicitada');
    assert.ok(!filteredDrafts.some(draft=>draft.id===otherDraftId),'el filtro excluye borradores de otras asignaturas');

    // UX04: the existing library endpoint scopes every collection to the requested subject.
    try{
    for(const [index,scopedSubject] of [subjectId,otherSubjectId].entries()){
      await pool.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config)
        VALUES($1,$2,$3,$4,'PUBLISHED',1,'{}') ON CONFLICT (id) DO NOTHING`,[`ws_library_aut_52_${index}`,tenantId,scopedSubject,`Taller biblioteca ${index}`]);
      await pool.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,title,config,version,created_at,updated_at,status,deleted_at,deleted_by_id)
        VALUES($1,$2,$3,$4,$5,'{}',1,$6,$6,'DRAFT',$6,$3)`,[`dr_library_deleted_52_${index}`,tenantId,teacher1.id,scopedSubject,`Retirado ${index}`,Date.now()]);
    }
    for(const [index,scopedSubject] of [subjectId,otherSubjectId].entries()){
      const libraryResponse=await fetch(`${baseUrl}/api/v1/authoring/library?subjectId=${encodeURIComponent(scopedSubject)}`,{headers:{Authorization:`Bearer ${tokenTeacher1}`}});
      assert.equal(libraryResponse.status,200);
      const library=await libraryResponse.json();
      assert.ok(library.workshops.some(row=>row.id===`ws_library_aut_52_${index}`));
      assert.ok(library.drafts.some(row=>row.id===(index===0?draftId:otherDraftId)));
      assert.ok(library.deletedDrafts.some(row=>row.id===`dr_library_deleted_52_${index}`));
      for(const kind of ['workshops','drafts','deletedDrafts'])assert.ok(library[kind].every(row=>row.subjectId===scopedSubject),`${kind} respeta la materia solicitada`);
    }
    }finally{
      await pool.query('DELETE FROM workshop_drafts WHERE tenant_id=$1 AND id=ANY($2::varchar[])',[tenantId,['dr_library_deleted_52_0','dr_library_deleted_52_1']]);
      await pool.query('DELETE FROM workshops WHERE tenant_id=$1 AND id=ANY($2::varchar[])',[tenantId,['ws_library_aut_52_0','ws_library_aut_52_1']]);
    }

    // =========================================================================
    // La ruta de compatibilidad ya no permite publicar contenido sin aprobación.
    const workshopId = `ws_aut_${Date.now()}`;
    const versionsBefore = Number((await pool.query('SELECT count(*) FROM workshop_versions WHERE tenant_id = $1', [tenantId])).rows[0].count);
    const directPublish = await fetch(`${baseUrl}/api/v1/authoring/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenTeacher1}` },
      body: JSON.stringify({
        workshopId,
        subjectId,
        title: 'Taller sin revisión docente',
        config: { rubricCriteria: [{ id: 'crit_1', name: 'Criterio', weight: 100 }] },
        targetSectionIds: [section1Id],
        evalMode: 'Híbrida'
      })
    });
    assert.equal(directPublish.status, 409);
    assert.equal((await directPublish.json()).code, 'DRAFT_APPROVAL_REQUIRED');

    // Un borrador persistido que aún no tiene aprobación tampoco puede publicarse por el alias.
    const unapprovedPublish = await fetch(`${baseUrl}/api/v1/authoring/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${tokenTeacher1}` },
      body: JSON.stringify({ draftId, expectedRevision: updatedDraft.revision })
    });
    assert.equal(unapprovedPublish.status, 409);
    assert.equal((await pool.query('SELECT count(*) FROM workshop_versions WHERE tenant_id = $1', [tenantId])).rows[0].count, String(versionsBefore));  } finally {
    server.close();
    await closeDbPool();
  }
});
