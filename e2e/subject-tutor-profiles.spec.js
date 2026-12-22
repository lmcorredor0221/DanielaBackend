import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { test, expect } from './fixtures/test.js';
import assert from 'node:assert/strict';
import { E2EHarness } from './fixtures/harness.js';
import { aiService } from '../apps/api/dist/services/ai.service.js';
import { AiRuntime } from '../apps/api/dist/services/ai-runtime.js';
import { SubjectTutorService } from '../apps/api/dist/application/subject-tutor.js';
import { randomUUID } from 'node:crypto';

const quoteIdentifier = name => `"${String(name).replaceAll('"', '""')}"`;

async function restoreRow(client, table, conflictColumns, keyValues, row) {
  const tableName = quoteIdentifier(table);
  const where = conflictColumns.map((column, index) => `${quoteIdentifier(column)} = $${index + 1}`).join(' AND ');
  const conflict = conflictColumns.map(quoteIdentifier).join(', ');
  if (!row) {
    await client.query(`DELETE FROM ${tableName} WHERE ${where}`, keyValues);
    return;
  }
  const columns = Object.keys(row);
  const columnSql = columns.map(quoteIdentifier).join(', ');
  const valuesSql = columns.map((_, index) => `$${index + 1}`).join(', ');
  const updates = columns.filter(column => !conflictColumns.includes(column))
    .map(column => `${quoteIdentifier(column)} = EXCLUDED.${quoteIdentifier(column)}`).join(', ');
  await client.query(
    `INSERT INTO ${tableName} (${columnSql}) VALUES (${valuesSql}) ON CONFLICT (${conflict}) DO UPDATE SET ${updates}`,
    columns.map(column => row[column])
  );
}

function withoutMonotonicUpdatedAt(row) {
  if (!row) return row;
  const { updated_at, ...rest } = row;
  return rest;
}

test.describe('AD-06: perfiles y conversaciones independientes del tutor de asignatura',()=>{
  let harness,subjectId,teacherId,studentId,facultyId,periodId,sectionId,enrollmentId,teacherCookie,studentCookie;
  let aiConfigSnapshot,usageRollupSnapshot,usagePeriod,memoryConfigExisted,memoryConfigSnapshot;
  const tenantId='inst_andina';

  test.beforeAll(async()=>{
    harness=new E2EHarness();await harness.start();
    aiConfigSnapshot=(await harness.pool.query('SELECT * FROM tenant_ai_configs WHERE tenant_id=$1',[tenantId])).rows[0] || null;
    usagePeriod=new Date().toISOString().slice(0,7);
    usageRollupSnapshot=(await harness.pool.query('SELECT * FROM ai_usage_rollups WHERE tenant_id=$1 AND period_ym=$2',[tenantId,usagePeriod])).rows[0] || null;
    memoryConfigExisted=aiService.inMemoryConfigs.has(tenantId);
    memoryConfigSnapshot=memoryConfigExisted ? structuredClone(aiService.inMemoryConfigs.get(tenantId)) : null;
    const suffix=Date.now(),now=Date.now();
    teacherId=`ad06_teacher_${suffix}`;studentId=`ad06_student_${suffix}`;
    facultyId=`ad06_faculty_${suffix}`;periodId=`ad06_period_${suffix}`;sectionId=`ad06_section_${suffix}`;enrollmentId=`ad06_enr_${suffix}`;
    subjectId=`ad06_subject_${suffix}`;
    await seedTenantAiConfig(harness.pool, tenantId,{activeProvider:'openai',openaiApiKey:'e2e-local-key',monthlyTokenLimit:5000000,monthlyBudgetUsd:50});
    await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
      ($1,$2,$3,'Docente AD06','docente','local','ACTIVE',$4),($5,$2,$6,'Estudiante AD06','estudiante','local','ACTIVE',$4)`,
      [teacherId,tenantId,`${teacherId}@andina.test`,now,studentId,`${studentId}@andina.test`]);
    await harness.pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,'Facultad AD06')`,[facultyId,tenantId]);
    await harness.pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,TRUE,$3,$4)`,[periodId,tenantId,now-86400000,now+86400000]);
    await harness.pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$1,'NEG301 AD06',3,'{}')`,[subjectId,tenantId,facultyId]);
    await harness.pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'{}',$5)`,[sectionId,tenantId,subjectId,periodId,teacherId]);
    await harness.pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at) VALUES($1,$2,$3,$4,$5,'ACTIVE',$6)`,[enrollmentId,tenantId,studentId,subjectId,sectionId,now]);
    const tokens=await harness.createTokens(tenantId,{docenteId:teacherId,estudianteId:studentId});
    teacherCookie={name:'at',value:tokens.docente,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
    studentCookie={name:'at',value:tokens.estudiante,url:harness.webUrl,httpOnly:true,sameSite:'Lax'};
  });

  test.afterAll(async()=>{
    try {
      if (harness?.pool && subjectId) {
        const client=await harness.pool.connect();
        try {
          await client.query('BEGIN');
          await client.query('DELETE FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM subject_tutor_messages WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM knowledge_ingestions WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId]);
          if (teacherId && studentId) {
            await client.query('DELETE FROM ai_calls WHERE tenant_id=$1 AND user_id=ANY($2::varchar[])',[tenantId,[teacherId,studentId]]);
            await client.query('DELETE FROM enrollments WHERE tenant_id=$1 AND id=$2',[tenantId,enrollmentId]);
          }
          await client.query('DELETE FROM class_sections WHERE tenant_id=$1 AND id=$2',[tenantId,sectionId]);
          await client.query('DELETE FROM subjects WHERE tenant_id=$1 AND id=$2',[tenantId,subjectId]);
          await client.query('DELETE FROM faculties WHERE tenant_id=$1 AND id=$2',[tenantId,facultyId]);
          await client.query('DELETE FROM academic_periods WHERE tenant_id=$1 AND id=$2',[tenantId,periodId]);
          if (teacherId && studentId) await client.query('DELETE FROM users WHERE tenant_id=$1 AND id=ANY($2::varchar[])',[tenantId,[teacherId,studentId]]);
          await restoreRow(client,'tenant_ai_configs',['tenant_id'],[tenantId],aiConfigSnapshot);
          await restoreRow(client,'ai_usage_rollups',['tenant_id','period_ym'],[tenantId,usagePeriod],usageRollupSnapshot);
          await client.query('COMMIT');

          const leftovers=await client.query(`SELECT
            (SELECT count(*) FROM users WHERE tenant_id=$1 AND id=ANY($2::varchar[]))::int AS users,
            (SELECT count(*) FROM subjects WHERE tenant_id=$1 AND id=$3)::int AS subjects,
            (SELECT count(*) FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$3)::int AS profiles,
            (SELECT count(*) FROM ai_calls WHERE tenant_id=$1 AND user_id=ANY($2::varchar[]))::int AS ai_calls`,[tenantId,[teacherId,studentId],subjectId]);
          assert.deepEqual(leftovers.rows[0],{users:0,subjects:0,profiles:0,ai_calls:0});
          const restoredConfig=(await client.query('SELECT * FROM tenant_ai_configs WHERE tenant_id=$1',[tenantId])).rows[0] || null;
          const restoredUsage=(await client.query('SELECT * FROM ai_usage_rollups WHERE tenant_id=$1 AND period_ym=$2',[tenantId,usagePeriod])).rows[0] || null;
          assert.deepEqual(withoutMonotonicUpdatedAt(restoredConfig),withoutMonotonicUpdatedAt(aiConfigSnapshot));
          if (restoredConfig && aiConfigSnapshot) {
            assert.ok(BigInt(restoredConfig.updated_at) >= BigInt(aiConfigSnapshot.updated_at),
              'updated_at must remain monotonic according to migration 0074');
          }
          assert.deepEqual(restoredUsage,usageRollupSnapshot);
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
      }
    } finally {
      if (memoryConfigExisted !== undefined) {
        if (memoryConfigExisted) aiService.inMemoryConfigs.set(tenantId,memoryConfigSnapshot);
        else aiService.inMemoryConfigs.delete(tenantId);
        AiRuntime.invalidate(tenantId);
      }
      await harness?.stop();
    }
  });

  test('docente activa dos perfiles; estudiante selecciona cada uno y conserva su historial tras recarga',async({browser})=>{
    test.setTimeout(90000);
    const errors=[];
    const teacherContext=await browser.newContext();await teacherContext.addCookies([teacherCookie]);
    const teacher=await teacherContext.newPage();teacher.on('pageerror',err=>errors.push(err.message));
    await teacher.goto(`${harness.webUrl}/#/login`);
    await teacher.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await teacher.goto(`${harness.webUrl}/#/docente/tutors`);
    const tutorACard=teacher.locator('article.card').filter({hasText:'Daniela'}).first();
    await expect(tutorACard).toBeVisible();
    await tutorACard.getByRole('button',{name:'Abrir tutor'}).click();
    await expect(teacher.locator('#tutor-detail-title')).toHaveText('Daniela');
    await teacher.locator('textarea[data-field="objective"]').fill('E2E_TUTOR_A');
    await teacher.getByRole('button',{name:'Guardar borrador'}).click();
    let savedProfile=(await harness.pool.query('SELECT status,current_version_number FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default=TRUE',[tenantId,subjectId])).rows[0];
    expect(savedProfile).toMatchObject({status:'DRAFT',current_version_number:1});
    expect(harness.aiRequestCount).toBe(0,'guardar un borrador de tutor no llama al LLM');
    await teacher.getByRole('tab',{name:'Prueba y activación'}).click();
    teacher.on('dialog',dialog=>dialog.accept());
    await teacher.getByRole('button',{name:'Activar cambios para estudiantes'}).click();
    await expect(teacher.locator('text=versión activa 2')).toBeVisible();
    savedProfile=(await harness.pool.query('SELECT status,current_version_number FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default=TRUE',[tenantId,subjectId])).rows[0];
    expect(savedProfile).toMatchObject({status:'ACTIVE',current_version_number:2});

    await teacher.getByRole('button',{name:'Volver a tutores'}).click();
    await teacher.getByRole('button',{name:'Crear tutor'}).click();
    await teacher.locator('input[name="name"]').fill('Tutor E2E B');
    await teacher.getByRole('button',{name:'Crear tutor borrador'}).click();
    const tutorBCard=teacher.locator('article.card').filter({hasText:'Tutor E2E B'}).first();
    await expect(tutorBCard).toBeVisible();
    await tutorBCard.getByRole('button',{name:'Abrir tutor'}).click();
    await expect(teacher.locator('#tutor-detail-title')).toHaveText('Tutor E2E B');
    await teacher.locator('textarea[data-field="objective"]').fill('E2E_TUTOR_B');
    await teacher.getByRole('button',{name:'Guardar borrador'}).click();
    const secondDraft=(await harness.pool.query('SELECT status,current_version_number FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND name=$3',[tenantId,subjectId,'Tutor E2E B'])).rows[0];
    expect(secondDraft).toMatchObject({status:'DRAFT',current_version_number:1});
    const studentSessionsBeforePreview=(await harness.pool.query('SELECT count(*)::int AS count FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId])).rows[0].count;
    await teacher.getByRole('tab',{name:'Prueba y activación'}).click();
    await teacher.getByRole('button',{name:'Probar tutor'}).click();
    const previewInput=teacher.locator('[data-testid="subject-tutor-preview"] textarea[name="studentMessage"]');
    await previewInput.fill('Consulta de prueba del borrador');
    await teacher.getByRole('button',{name:'Enviar mensaje'}).click();
    await expect(teacher.locator('[data-testid="subject-tutor-preview"]')).toContainText('E2E_TUTOR_B');
    expect((await harness.pool.query('SELECT count(*)::int AS count FROM subject_tutor_conversations WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId])).rows[0].count).toBe(studentSessionsBeforePreview);
    expect((await harness.pool.query('SELECT count(*)::int AS count FROM subject_tutor_previews WHERE tenant_id=$1 AND subject_id=$2',[tenantId,subjectId])).rows[0].count).toBe(1);
    expect((await harness.pool.query(`SELECT count(*)::int AS count FROM subject_tutor_preview_messages m JOIN subject_tutor_previews p
      ON p.tenant_id=m.tenant_id AND p.id=m.preview_id WHERE p.tenant_id=$1 AND p.subject_id=$2`,[tenantId,subjectId])).rows[0].count).toBe(2);
    expect(harness.aiRequestCount).toBe(1,'only the explicit preview consults the local provider fixture');
    await teacher.locator('#overlay').getByRole('button',{name:'Cerrar'}).click();
    await teacher.reload();
    await expect(teacher.locator('#tutor-detail-title')).toHaveText('Tutor E2E B');
    await teacher.getByRole('tab',{name:'Prueba y activación'}).click();
    await teacher.getByRole('button',{name:'Continuar prueba'}).click();
    await expect(teacher.locator('[data-testid="subject-tutor-preview"]')).toContainText('Consulta de prueba del borrador');
    expect(harness.aiRequestCount).toBe(1,'reopening a saved preview reads its transcript without another provider call');
    await teacher.locator('#overlay').getByRole('button',{name:'Cerrar'}).click();
    await teacher.getByRole('button',{name:'Activar cambios para estudiantes'}).click();
    await expect(teacher.locator('text=versión activa 2')).toBeVisible();
    expect(harness.aiRequestCount).toBe(1,'crear, guardar y activar tutores no llama al LLM; sólo el preview explícito lo hizo');
    await teacher.goto(`${harness.webUrl}/#/docente/create`);
    await expect(teacher.getByRole('heading',{level:1,name:'Crear un taller',exact:true})).toBeVisible();
    const workshopObjective=await teacher.evaluate(()=>window.App.S().creator?.cfg?.objective||'');
    expect(workshopObjective).not.toContain('E2E_TUTOR_');
    await teacherContext.close();

    const studentContext=await browser.newContext();await studentContext.addCookies([studentCookie]);
    const student=await studentContext.newPage();student.on('pageerror',err=>errors.push(err.message));
    await student.goto(`${harness.webUrl}/#/login`);
    await student.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await student.goto(`${harness.webUrl}/#/estudiante/tutor`);
    await student.locator('[data-testid=student-tutor-enrollments] .card').filter({hasText:'NEG301 AD06'}).getByRole('button',{name:'Conversar con Daniela'}).click();
    const tutorSelect=student.locator('#est-tutor-select');await tutorSelect.waitFor();
    await expect(tutorSelect.locator('option')).toHaveCount(2);
    await student.locator('#sub-chat-inp').fill('Consulta para el tutor A');
    await student.locator('[data-act="estTutorSend"]').click();
    await expect(student.locator('#sub-chat-log')).toContainText('E2E_TUTOR_A');

    const tutorBId=await tutorSelect.locator('option').filter({hasText:'Tutor E2E B'}).getAttribute('value');
    await tutorSelect.selectOption(tutorBId);
    await expect(student.locator('#sub-chat-log')).not.toContainText('Consulta para el tutor A');
    await student.locator('#sub-chat-inp').fill('Consulta para el tutor B');
    await student.locator('[data-act="estTutorSend"]').click();
    await expect(student.locator('#sub-chat-log')).toContainText('E2E_TUTOR_B');

    const tutorAId=await tutorSelect.locator('option').filter({hasText:'Daniela'}).getAttribute('value');
    await tutorSelect.selectOption(tutorAId);
    await expect(student.locator('#sub-chat-log')).toContainText('Consulta para el tutor A');
    await expect(student.locator('#sub-chat-log')).not.toContainText('Consulta para el tutor B');
    await student.reload();
    await student.waitForFunction(()=>window.App?.S?.().session?.auth===true);
    await expect(student.locator('#sub-chat-log')).toContainText('Consulta para el tutor A');
    await tutorSelect.selectOption(tutorBId);
    await expect(student.locator('#sub-chat-log')).toContainText('Consulta para el tutor B');
    await expect(student.locator('#sub-chat-log')).not.toContainText('Consulta para el tutor A');

    const profiles=(await harness.pool.query(`SELECT name,status,current_version_number FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 ORDER BY is_default DESC,name`,[tenantId,subjectId])).rows;
    expect(profiles).toEqual(expect.arrayContaining([
      expect.objectContaining({name:'Daniela',status:'ACTIVE',current_version_number:2}),
      expect.objectContaining({name:'Tutor E2E B',status:'ACTIVE',current_version_number:2})
    ]));
    const histories=(await harness.pool.query(`SELECT p.name,count(m.id)::int AS messages FROM subject_tutor_conversations c
      JOIN subject_tutor_profiles p ON p.tenant_id=c.tenant_id AND p.subject_id=c.subject_id AND p.id=c.profile_id
      JOIN subject_tutor_messages m ON m.tenant_id=c.tenant_id AND m.subject_id=c.subject_id AND m.conversation_id=c.id
      WHERE c.tenant_id=$1 AND c.subject_id=$2 AND c.user_id=$3 GROUP BY p.name`,[tenantId,subjectId,studentId])).rows;
    expect(histories).toEqual(expect.arrayContaining([expect.objectContaining({name:'Daniela',messages:2}),expect.objectContaining({name:'Tutor E2E B',messages:2})]));
    const usage=(await harness.pool.query(`SELECT provider,call_status,usage_source FROM ai_calls WHERE tenant_id=$1 AND user_id=$2 ORDER BY created_at`,[tenantId,studentId])).rows;
    expect(usage).toHaveLength(2);
    expect(usage.every(row=>row.provider==='openai'&&row.call_status==='COMPLETED'&&row.usage_source==='FIXTURE')).toBe(true);
    expect(harness.aiRequestCount).toBe(3);
    // H23: a real conversation with a retrieved source survives a fresh page.
    const service=new SubjectTutorService(harness.pool);
    const teacherPrincipal={tenantId,userId:teacherId,role:'docente'};
    const title='Lectura sobre equilibrio de masas';
    const question='¿Cómo comparar la masa de dos cajas con una balanza de equilibrio?';
    const source=await service.addSource(teacherPrincipal,subjectId,{
      title,content:'La masa de dos cajas se puede comparar con una balanza de equilibrio. Dos cajas de la misma masa equilibran los platillos.'
    });
    const draft=await service.saveConfig(teacherPrincipal,subjectId,{
      objective:'E2E_TUTOR_A',concepts:'masa y equilibrio',knowledgeMode:'HYBRID',
      knowledgeSourceIds:[source.id],tutorRules:[],language:'es'
    },tutorAId);
    await service.activateDraft(teacherPrincipal,subjectId,tutorAId,Number(draft.draft.revision),randomUUID());
    await tutorSelect.selectOption(tutorAId);
    await expect(student.locator('#sub-chat-log')).toContainText('Consulta para el tutor A');
    await student.locator('[data-act=estTutorNew]').click();
    await expect(student.locator('#sub-chat-log .msg')).toHaveCount(0);
    await student.locator('#sub-chat-inp').fill(question);
    await student.locator('[data-act=estTutorSend]').click();
    const citedReply=student.locator('#sub-chat-log .msg.ai').filter({hasText:'E2E_TUTOR_A'});
    await expect(citedReply).toContainText(title);
    await student.screenshot({path:test.info().outputPath('H23-turno.jpg')});
    const callsBeforeReload=harness.aiRequestCount;
    await student.reload();
    await expect(citedReply).toContainText(title);
    await expect(student.locator('#sub-chat-log .msg.me')).not.toContainText(title);
    await student.screenshot({path:test.info().outputPath('H23-recarga.jpg')});
    await tutorSelect.selectOption(tutorBId);
    await expect(student.locator('#sub-chat-log')).toContainText('Consulta para el tutor B');
    await expect(student.locator('#sub-chat-log')).not.toContainText(title);
    expect(harness.aiRequestCount).toBe(callsBeforeReload);
    expect(errors).toEqual([]);
    await studentContext.close();
  });
});
