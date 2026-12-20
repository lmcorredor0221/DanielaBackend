import { reviewFixture } from './helpers/authoring-review-fixture.js';
import { withLocalAuthoringReviewProvider } from './helpers/local-authoring-review-provider.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { getDbPool } from '../dist/db/pool.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { aiService } from '../dist/services/ai.service.js';
import { AiRuntime } from '../dist/services/ai-runtime.js';
import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';

test('CT09 - AuthoringDraftService: ciclo de vida de borrador, revisión y aprobación exacta', async () => {
  const pool = getDbPool();
  const service = new AuthoringDraftService(pool);
  const tenantId = 'inst_andina';
  const teacherId = 'u_docente_andina_ct09';
  const otherTeacherId = 'u_docente_ajeno_ct09';
  const subjectId = 'sub_andina_mat';

  const actorTeacher = { tenantId, userId: teacherId, role: 'docente' };
  const actorOther = { tenantId, userId: otherTeacherId, role: 'docente' };

  // 1. Preparar seed para el test en la BD desechable
  await withTenant(pool, tenantId, async (client) => {
    await client.query(`
      INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
      VALUES ('per_2026_ct09', $1, '2026-CT09', true, 1767225600000, 1783036800000)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId]);

    await client.query(`
      INSERT INTO users (id, tenant_id, email, name, role, provider, status, created_at)
      VALUES ($1, $2, 'docente_ct09@andina.edu', 'Docente CT09', 'docente', 'local', 'ACTIVE', $3),
             ($4, $2, 'docente_ajeno_ct09@andina.edu', 'Docente Ajeno CT09', 'docente', 'local', 'ACTIVE', $3)
      ON CONFLICT (tenant_id, email) DO NOTHING;
    `, [teacherId, tenantId, Date.now(), otherTeacherId]);

    await client.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES('fac_ct09',$1,'CT09','Fixture') ON CONFLICT DO NOTHING`,[tenantId]);
    await client.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level) VALUES($1,$2,'fac_ct09','CT09','Álgebra',3,'10') ON CONFLICT DO NOTHING`,[subjectId,tenantId]);
    await client.query(`
      UPDATE subjects SET tutor_config = '{"knowledgeMode":"HYBRID"}' WHERE tenant_id = $1 AND id = $2;
    `, [tenantId, subjectId]);

    await client.query(`
      INSERT INTO competencies (id, tenant_id, subject_id, name, description)
      VALUES ('comp_ct09_1', $1, $2, 'Competencia Álgebra', 'Resolución formal')
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, subjectId]);

    await client.query(`
      INSERT INTO learning_objectives (id, tenant_id, subject_id, text)
      VALUES ('obj_ct09_1', $1, $2, 'Derivar funciones polinómicas')
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, subjectId]);

    await client.query(`
      INSERT INTO concepts (id, tenant_id, subject_id, name, description)
      VALUES ('cpt_ct09_1', $1, $2, 'Derivada', 'Razón de cambio instantánea')
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, subjectId]);
    await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE','obj_ct09_1','comp_ct09_1') ON CONFLICT DO NOTHING`,[tenantId,subjectId]);
    await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,'NULL:LEGACY_TEMPLATE','comp_ct09_1','cpt_ct09_1') ON CONFLICT DO NOTHING`,[tenantId,subjectId]);

    await client.query(`
      INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
      VALUES ('sec_ct09_1', $1, $2, 'Grupo 101', 'per_2026_ct09', '{"days":["Lunes"]}', $3)
      ON CONFLICT (id) DO NOTHING;
    `, [tenantId, subjectId, teacherId]);
    for(const id of ['one','two']){
      await client.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,'Estudiante CT09','estudiante','local','ACTIVE',$4) ON CONFLICT DO NOTHING`,
        ['stu_ct09_'+id,tenantId,id+'@example.invalid',Date.now()]);
      await client.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at)
        VALUES($1,$2,$3,$4,'sec_ct09_1','ACTIVE',$5) ON CONFLICT DO NOTHING`,
        ['en_ct09_'+id,tenantId,'stu_ct09_'+id,subjectId,Date.now()]);
    }
  });

  const validConfig = {
    schemaVersion: 2,
    creationMode: 'MANUAL',
    academicContext: {
      subjectId,
      gradeLevel: '10'
    },
    hintsPolicy: 'tiered',
    maxHints: 3,
    rubricCriteria: [{ id: 'crit_1', name: 'Procedimiento', weight: 100 }],
    phases: [{
      name: 'Fase Inicial',
      items: [{
        id: 'item_1',
        question: '¿Cuál es la derivada de 2x?',
        expectedSolution: '2',
        maxPoints: 10,
        curriculum: {
          competencyIds: ['comp_ct09_1'],
          learningObjectiveIds: ['obj_ct09_1'],
          conceptIds: ['cpt_ct09_1'],
          criterionIds: ['crit_1']
        }
      }]
    }]
  };

  const publicationParams = {
    targetSectionIds: ['sec_ct09_1'],
    recipientStudentIds:['stu_ct09_one'],notify:true,
    dueDate: Date.now() + 86400000,
    weight: 0,
    isGraded: false,
    evalMode: 'Híbrida'
  };

  // 2. Crear borrador inicial (Revisión 1)
  const created = await service.create(actorTeacher, {
    subjectId,
    title: 'Taller Álgebra Lineal CT09',
    config: validConfig,
    publication: publicationParams
  });

  const draftId = created.id;
  assert.ok(draftId);
  assert.equal(created.revision, 1);
  assert.equal(created.status, 'DRAFT');

  // 3. Alumno/Docente ajeno NO puede editar ni revisar
  await assert.rejects(
    service.update(actorOther, draftId, {
      subjectId,
      title: 'Taller Manipulado',
      config: validConfig,
      publication: publicationParams,
      expectedRevision: 1
    }),
    /Borrador o contexto no encontrado/
  );

  await assert.rejects(
    service.review(actorOther, draftId, 1),
    /Borrador o contexto no encontrado/
  );

  // 4. Intentar publicar sin aprobación vigente debe ser rechazado
  await assert.rejects(
    service.publish(actorTeacher, draftId, 1),
    /Aprueba exactamente la revisión guardada antes de publicar/
  );

  // 5. Revisar y Aprobar borrador (revisión 1)
  // El fixture local ejecuta el contrato con un límite holgado y aislado; el
  // proveedor HTTP se sirve desde loopback y nunca alcanza un proveedor externo.
  await seedTenantAiConfig(pool, tenantId, { tokensPerMinute: 1_000_000, monthlyTokenLimit: 10_000_000 });
  const withReviewProvider = run => withLocalAuthoringReviewProvider({ pool, tenantId, aiService, AiRuntime }, run);
  const reviewed = await reviewFixture(service, pool, actorTeacher, draftId, 1, withReviewProvider);
  assert.equal(reviewed.status, 'IN_REVIEW');
  assert.ok(reviewed.contentHash);

  const approved = await service.approve(actorTeacher, draftId, reviewed.revision, reviewed.contentHash);
  assert.equal(approved.status, 'APPROVED');
  assert.ok(approved.approval);
  assert.equal(approved.approval.contentHash, reviewed.contentHash);

  // 6. Edición posterior a aprobación invalida la aprobación previa (pasa a DRAFT)
  const updated = await service.update(actorTeacher, draftId, {
    subjectId,
    title: 'Taller Álgebra Lineal CT09 (Modificado)',
    config: validConfig,
    publication: publicationParams,
    expectedRevision: approved.revision
  });

  assert.equal(updated.status, 'DRAFT', 'La edición posterior a aprobación debe regresar el borrador a DRAFT');
  assert.equal(updated.approval, null, 'La aprobación previa debe haber sido invalidada');

  // 7. Conflicto de concurrencia: intentar editar con revisión desactualizada (409)
  await assert.rejects(
    service.update(actorTeacher, draftId, {
      subjectId,
      title: 'Taller Concurrente Antiguo',
      config: validConfig,
      publication: publicationParams,
      expectedRevision: 1
    }),
    (err) => err.status === 409 || /cambió/.test(err.message)
  );

  // Un cambio de título invalida la aprobación, pero admite reutilizar la revisión
  // pedagógica. Modificamos también la pregunta para exigir una segunda revisión real.
  const editedConfig = structuredClone(validConfig);
  const editedItem = editedConfig.phases[0].items[0];
  editedItem.question = '¿Cuál es la derivada de 3x?';
  editedItem.expectedSolution = '3';
  const edited = await service.update(actorTeacher, draftId, {
    subjectId, title: updated.title, config: editedConfig,
    publication: publicationParams, expectedRevision: updated.revision
  });
  assert.equal(edited.status, 'DRAFT');
  assert.equal(edited.approval, null);
  assert.ok(edited.revision > updated.revision);

  // 8. Revisar, aprobar revisión actualizada y publicar exitosamente
  const reviewed2 = await reviewFixture(service, pool, actorTeacher, draftId, edited.revision, withReviewProvider);
  assert.notEqual(reviewed2.contentHash, reviewed.contentHash);
  const approved2 = await service.approve(actorTeacher, draftId, reviewed2.revision, reviewed2.contentHash);
  assert.equal(approved2.status, 'APPROVED');

  const published = await service.publish(actorTeacher, draftId, approved2.revision);
  assert.equal(published.status, 'PUBLISHED');
  assert.ok(published.workshopId);
  assert.equal(published.publishedVersionNumber, 1);

  // 9. Publicar dos veces es idempotente
  const republished = await service.publish(actorTeacher, draftId, approved2.revision);
  assert.equal(republished.publishedVersionNumber, published.publishedVersionNumber);
  assert.equal(republished.contentHash, published.contentHash);

  const notices=workshopId=>withTenant(pool,tenantId,async client=>(await client.query(`SELECT payload->>'recipient' AS who FROM outbox_events
    WHERE tenant_id=$1 AND event_type='notify' AND payload->>'workshopId'=$2
    AND payload->>'recipient' IN ('stu_ct09_one','stu_ct09_two') ORDER BY who`,[tenantId,workshopId])).rows.map(x=>x.who));
  assert.deepEqual(await notices(published.workshopId),['stu_ct09_one']);
  for(const notify of [true,false,undefined]){
    const publication={...publicationParams,recipientStudentIds:[]};
    if(notify===undefined)delete publication.notify;else publication.notify=notify;
    const next=await service.create(actorTeacher,{subjectId,title:'Taller Álgebra Lineal CT09',config:validConfig,publication});
    const review=await reviewFixture(service,pool,actorTeacher,next.id,next.revision,withReviewProvider);
    const approval=await service.approve(actorTeacher,next.id,review.revision,review.contentHash);
    assert.deepEqual(await notices(next.id),[]);
    const result=await service.publish(actorTeacher,next.id,approval.revision);
    assert.deepEqual(await notices(result.workshopId),notify?['stu_ct09_one','stu_ct09_two']:[]);
  }
  await pool.end();
});
