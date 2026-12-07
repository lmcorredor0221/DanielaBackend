import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import pg from 'pg';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { PgKnowledgeRepository } from '../dist/infrastructure/pg/knowledge.repo.js';
import { blobStore } from '../dist/routes/files.routes.js';
import { User } from '@plataforma/domain';

test('MT98-T02 / HA07b-T02: I54 — retención purga transitorios y conserva fuentes y archivos históricos', async () => {
  let server;
  const testBlobKeys=[];
  const authOwnerPool = new pg.Pool({ connectionString: process.env.TEST_DATABASE_URL });
  try {
    const pool = getDbPool();
    const userRepo = new PgUserRepository(pool);
    const knowledgeRepo = new PgKnowledgeRepository(pool);
    const now = Date.now();
    const runId = `${now}_${Math.random().toString(36).slice(2, 6)}`;
    const tenantId = 'inst_andina';

    // 1. Usuarios: Admin, Docente, Estudiante A y Estudiante B
    const adminUser = new User(
      `usr_adm_lc_${runId}`,
      tenantId,
      `adm_lc_${runId}@andina.edu`,
      'Admin Lifecycle',
      'admin',
      'local',
      'ACTIVE',
      now
    );
    const teacherUser = new User(
      `usr_doc_lc_${runId}`,
      tenantId,
      `doc_lc_${runId}@andina.edu`,
      'Docente Lifecycle',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    const studentA = new User(
      `usr_st_a_${runId}`,
      tenantId,
      `st_a_${runId}@andina.edu`,
      'Estudiante A Persona',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );
    const studentB = new User(
      `usr_st_b_${runId}`,
      tenantId,
      `st_b_${runId}@andina.edu`,
      'Estudiante B Intacto',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );

    await userRepo.save(adminUser);
    await userRepo.save(teacherUser);
    await userRepo.save(studentA);
    await userRepo.save(studentB);

    // Cada token queda ligado a una sesión local vigente. El middleware actual
    // rechaza tokens sin sid y sesiones LEGACY que no acreditan el método del tenant.
    const sessionA = `sess_a_${runId}`;
    const sessionB = `sess_b_${runId}`;
    const sessionAdmin = `sess_adm_${runId}`;
    const sessionTeacher = `sess_doc_${runId}`;

    // Tokens JWT
    const tokenA = await signAccessToken({
      sub: studentA.id,
      tid: tenantId,
      role: 'estudiante',
      sid: sessionA,
      email: studentA.email
    });
    const tokenB = await signAccessToken({
      sub: studentB.id,
      tid: tenantId,
      role: 'estudiante',
      sid: sessionB,
      email: studentB.email
    });
    const adminToken = await signAccessToken({
      sub: adminUser.id,
      tid: tenantId,
      role: 'admin',
      sid: sessionAdmin,
      email: adminUser.email
    });
    const teacherToken = await signAccessToken({
      sub: teacherUser.id,
      tid: tenantId,
      role: 'docente',
      sid: sessionTeacher,
      email: teacherUser.email
    });

    // Sembrar consentimientos para A y B
    await pool.query(
      `INSERT INTO consent_records (id, tenant_id, user_id, consent_type, granted, ip_address, created_at)
       VALUES ($1, $2, $3, 'LEY_1581_DATA_PROCESSING', TRUE, '127.0.0.1', $4);`,
      [`cns_a_${runId}`, tenantId, studentA.id, now]
    );
    await pool.query(
      `INSERT INTO consent_records (id, tenant_id, user_id, consent_type, granted, ip_address, created_at)
       VALUES ($1, $2, $3, 'LEY_1581_DATA_PROCESSING', TRUE, '127.0.0.1', $4);`,
      [`cns_b_${runId}`, tenantId, studentB.id, now]
    );

    // Sembrar archivos físicos y en BD para A y B
    const storageKeyA = `test_blob_a_${runId}.bin`;
    const storageKeyB = `test_blob_b_${runId}.bin`;
    testBlobKeys.push(storageKeyA,storageKeyB);
    await blobStore.put(storageKeyA, Buffer.from('Contenido confidencial de A'));
    await blobStore.put(storageKeyB, Buffer.from('Contenido confidencial de B'));

    await pool.query(
      `INSERT INTO files (id, tenant_id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at)
       VALUES ($1, $2, $3, 'evidencia_a.pdf', 'application/pdf', 28, $4, $5);`,
      [`file_a_${runId}`, tenantId, studentA.id, storageKeyA, now]
    );
    await pool.query(
      `INSERT INTO files (id, tenant_id, uploaded_by, filename, mime_type, size_bytes, storage_key, created_at)
       VALUES ($1, $2, $3, 'evidencia_b.pdf', 'application/pdf', 28, $4, $5);`,
      [`file_b_${runId}`, tenantId, studentB.id, storageKeyB, now]
    );

    // Sembrar notificaciones para A y B
    await pool.query(
      `INSERT INTO notifications (id, tenant_id, user_id, title, body, read, created_at)
       VALUES ($1, $2, $3, 'Bienvenido A', 'Mensaje para A', FALSE, $4);`,
      [`notif_a_${runId}`, tenantId, studentA.id, now]
    );
    await pool.query(
      `INSERT INTO notifications (id, tenant_id, user_id, title, body, read, created_at)
       VALUES ($1, $2, $3, 'Bienvenido B', 'Mensaje para B', FALSE, $4);`,
      [`notif_b_${runId}`, tenantId, studentB.id, now]
    );

    // Sembrar sesiones LOCAL vigentes para todos los principales de esta prueba.
    await pool.query(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, family_id, refresh_token_hash, user_agent,
         expires_at, revoked, created_at, last_used_at, auth_method, auth_policy_version)
       VALUES ($1, $2, $3, $4, $5, 'Mocha/Test', $6, FALSE, $7, $7, 'LOCAL', 1);`,
      [sessionA, tenantId, studentA.id, `fam_a_${runId}`, 'hash_token_a', now + 3600000, now]
    );
    await pool.query(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, family_id, refresh_token_hash, user_agent,
         expires_at, revoked, created_at, last_used_at, auth_method, auth_policy_version)
       VALUES ($1, $2, $3, $4, $5, 'Mocha/Test', $6, FALSE, $7, $7, 'LOCAL', 1);`,
      [sessionB, tenantId, studentB.id, `fam_b_${runId}`, 'hash_token_b', now + 3600000, now]
    );
    await pool.query(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, family_id, refresh_token_hash, user_agent,
         expires_at, revoked, created_at, last_used_at, auth_method, auth_policy_version)
       VALUES ($1, $2, $3, $4, $5, 'Mocha/Test', $6, FALSE, $7, $7, 'LOCAL', 1);`,
      [sessionAdmin, tenantId, adminUser.id, `fam_adm_${runId}`, 'hash_token_admin', now + 3600000, now]
    );
    await pool.query(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, family_id, refresh_token_hash, user_agent,
         expires_at, revoked, created_at, last_used_at, auth_method, auth_policy_version)
       VALUES ($1, $2, $3, $4, $5, 'Mocha/Test', $6, FALSE, $7, $7, 'LOCAL', 1);`,
      [sessionTeacher, tenantId, teacherUser.id, `fam_doc_${runId}`, 'hash_token_teacher', now + 3600000, now]
    );

    // Levantar servidor HTTP
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // -------------------------------------------------------------------------
    // TEST 1: Exportación Personal y Aislamiento A vs B ("Exportar cuenta de A nunca toca B")
    // -------------------------------------------------------------------------
    const expRes = await fetch(`${baseUrl}/api/v1/lifecycle/export-personal`, {
      headers: { Authorization: `Bearer ${tokenA}` }
    });
    assert.equal(expRes.status, 200, `Estudiante A debe poder exportar sus datos (${await expRes.clone().text()})`);
    const expData = await expRes.json();
    assert.equal(expData.success, true);
    assert.equal(expData.userId, studentA.id);
    assert.equal(expData.data.user.email, studentA.email);
    assert.equal(expData.data.consents.length, 1);
    assert.equal(expData.data.files.length, 1);
    assert.equal(expData.data.files[0].filename, 'evidencia_a.pdf');
    assert.equal(expData.data.notifications.length, 1);
    assert.equal(expData.data.notifications[0].title, 'Bienvenido A');

    // Comprobar que NINGÚN dato de B aparece en la exportación de A
    const rawExportStr = JSON.stringify(expData);
    assert.ok(!rawExportStr.includes(studentB.id), 'Exportación de A no debe contener ID de B');
    assert.ok(!rawExportStr.includes(studentB.email), 'Exportación de A no debe contener email de B');
    assert.ok(!rawExportStr.includes('evidencia_b.pdf'), 'Exportación de A no debe contener archivos de B');
    assert.ok(!rawExportStr.includes('Bienvenido B'), 'Exportación de A no debe contener notificaciones de B');
    assert.ok(!rawExportStr.includes('storage_key'), 'Exportación de A no debe filtrar storage_key');

    // Verificar que auditoría registró PERSONAL_DATA_EXPORTED
    const auditExpRes = await pool.query(
      `SELECT * FROM audit_events WHERE tenant_id = $1 AND action = 'PERSONAL_DATA_EXPORTED' AND entity_id = $2;`,
      [tenantId, studentA.id]
    );
    assert.ok(auditExpRes.rows.length >= 1, 'Debe registrar evento de auditoría para la exportación');

    // -------------------------------------------------------------------------
    // TEST 2: Borrado Autorizado, Anonimización e Idempotencia ("Borrar cuenta de A nunca toca B")
    // -------------------------------------------------------------------------
    const delRes = await fetch(`${baseUrl}/api/v1/lifecycle/delete-account`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenA}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({})
    });
    assert.equal(delRes.status, 200, 'Estudiante A debe poder borrar su cuenta');
    const delData = await delRes.json();
    assert.equal(delData.success, true);
    assert.equal(delData.userId, studentA.id);

    // 2.a: El archivo físico de A en blobStore fue eliminado
    const blobAExists = await blobStore.exists(storageKeyA);
    assert.equal(blobAExists, false, 'Blob físico de A debe haber sido eliminado del disco');

    // 2.b: Sesiones de A eliminadas
    const sessA = await pool.query(`SELECT * FROM auth_sessions WHERE user_id = $1;`, [studentA.id]);
    assert.equal(sessA.rows.length, 0, 'Sesiones activas de A deben eliminarse');

    // 2.c: Notificaciones de A eliminadas
    const notifA = await pool.query(`SELECT * FROM notifications WHERE user_id = $1;`, [studentA.id]);
    assert.equal(notifA.rows.length, 0, 'Notificaciones de A deben eliminarse');

    // 2.d: Consentimientos de A eliminados
    const consA = await pool.query(`SELECT * FROM consent_records WHERE user_id = $1;`, [studentA.id]);
    assert.equal(consA.rows.length, 0, 'Consentimientos de A deben eliminarse');

    // 2.e: Usuario B permanece completamente INTACTO
    const blobBExists = await blobStore.exists(storageKeyB);
    assert.equal(blobBExists, true, 'Blob físico de B debe permanecer intacto');
    const sessB = await pool.query(`SELECT * FROM auth_sessions WHERE user_id = $1;`, [studentB.id]);
    assert.equal(sessB.rows.length, 1, 'Sesión de B debe permanecer intacta');
    const notifB = await pool.query(`SELECT * FROM notifications WHERE user_id = $1;`, [studentB.id]);
    assert.equal(notifB.rows.length, 1, 'Notificación de B debe permanecer intacta');
    const userBRow = await pool.query(`SELECT * FROM users WHERE id = $1;`, [studentB.id]);
    assert.equal(userBRow.rows.length, 1);
    assert.equal(userBRow.rows[0].email, studentB.email);

    // 2.f: Idempotencia: Llamar de nuevo a borrar cuenta de A no debe fallar ni duplicar eventos
    const delRetryRes = await fetch(`${baseUrl}/api/v1/lifecycle/delete-account`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ userId: studentA.id })
    });
    assert.equal(delRetryRes.status, 200, 'Llamada repetida de borrado debe ser idempotente');
    const delRetryData = await delRetryRes.json();
    assert.equal(delRetryData.success, true);
    assert.equal(delRetryData.alreadyDeleted, true, 'Debe indicar que el usuario ya estaba eliminado');

    // -------------------------------------------------------------------------
    // TEST 3: Archivar no destruye documentos que pueden estar fijados en talleres o sesiones históricas.
    // -------------------------------------------------------------------------
    const facultyId = `fac_lc_${now}`;
    const subjectId = `sub_lc_${now}`;
    const sourceId = `src_lc_${now}`;

    await pool.query(
      `INSERT INTO faculties (id, tenant_id, code, name) VALUES ($1, $2, $3, 'Facultad Ciencias') ON CONFLICT DO NOTHING;`,
      [facultyId, tenantId, `FC_${now}`]
    );
    await pool.query(
      `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
       VALUES ($1, $2, $3, $4, 'Física Clásica', 3) ON CONFLICT DO NOTHING;`,
      [subjectId, tenantId, facultyId, `FIS_${now}`]
    );

    // Crear fuente y dos fragmentos indexados
    await knowledgeRepo.saveSource({
      id: sourceId,
      tenantId,
      subjectId,
      title: 'Leyes de Newton y Mecánica',
      type: 'DOCUMENT',
      reference: 'referencia_manual',
      verified: true
    });

    await knowledgeRepo.saveChunk({
      id: `chk_1_${now}`,
      tenantId,
      sourceId,
      chunkIndex: 0,
      title: 'Primera Ley de Newton',
      content: 'Un objeto permanece en reposo a menos que actúe una fuerza externa neta.',
      tokenCount: 15,
      createdAt: now
    });

    await knowledgeRepo.saveChunk({
      id: `chk_2_${now}`,
      tenantId,
      sourceId,
      chunkIndex: 1,
      title: 'Segunda Ley de Newton',
      content: 'La fuerza es igual a la masa multiplicada por la aceleración F=ma.',
      tokenCount: 14,
      createdAt: now
    });

    // Validar que la búsqueda encuentra los chunks antes de borrar
    const initialChunks = await knowledgeRepo.listChunksBySource(tenantId, sourceId);
    assert.equal(initialChunks.length, 2, 'Deben existir 2 chunks antes de borrar');

    const searchPre = await knowledgeRepo.searchChunks(tenantId, 'fuerza aceleración', { sourceIds: [sourceId] });
    assert.ok(searchPre.length >= 1, 'Debe encontrar chunks con FTS');

    // Docente archiva la fuente desde el endpoint de ciclo de vida.
    const delSrcRes = await fetch(`${baseUrl}/api/v1/lifecycle/source/${sourceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(delSrcRes.status, 200, 'Docente debe poder eliminar fuente');
    const delSrcData = await delSrcRes.json();
    assert.equal(delSrcData.success, true);
    assert.equal(delSrcData.scope, 'GLOBAL_SOURCE');
    assert.equal(delSrcData.deletedChunksCount, 0, 'Archivar no purga fragmentos que pueden usar versiones históricas.');

    // El repositorio conserva la fuente y los fragmentos para usos históricos.
    const remainingChunks = await knowledgeRepo.listChunksBySource(tenantId, sourceId);
    assert.equal(remainingChunks.length, 2, 'Los fragmentos deben preservarse al archivar la fuente.');
    const archivedSource = await knowledgeRepo.findSourceById(tenantId, sourceId);
    assert.equal(archivedSource.sourceStatus, 'ARCHIVED');

    const searchPost = await knowledgeRepo.searchChunks(tenantId, 'fuerza aceleración', { sourceIds: [sourceId] });
    const foundArchivedSource = searchPost.some((c) => c.sourceId === sourceId);
    assert.equal(foundArchivedSource, false, 'Archivar impide nuevas recuperaciones, aunque conserva archivo y fragmentos para trazabilidad.');

    // Idempotencia: Volver a llamar a eliminar la fuente
    const delSrcRetryRes = await fetch(`${baseUrl}/api/v1/lifecycle/source/${sourceId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${teacherToken}` }
    });
    assert.equal(delSrcRetryRes.status, 200);
    const delSrcRetryData = await delSrcRetryRes.json();
    assert.equal(delSrcRetryData.success, true);
    assert.equal(delSrcRetryData.deletedChunksCount, 0, 'Archivar repetidamente conserva los mismos fragmentos.');

    // -------------------------------------------------------------------------
    // TEST 4: Purga de Retención Programada
    // -------------------------------------------------------------------------
    // Una purga institucional nunca obtiene la capability global de autenticación.
    const authBucketHash = crypto.createHash('sha256').update(`lifecycle-retention-${runId}`).digest('hex');
    const authSeed = await authOwnerPool.connect();
    try {
      await authSeed.query('BEGIN');
      await authSeed.query('SET LOCAL ROLE auth_access_capability');
      await authSeed.query(`INSERT INTO public_auth_access.auth_access_attempts
        (purpose,bucket_hash,hit_count,window_started_at,expires_at,updated_at)
        VALUES('IP_PER_MINUTE',$1,1,$2::bigint-60000,$2::bigint-1,$2::bigint-1)`, [authBucketHash, now]);
      await authSeed.query('COMMIT');
    } catch (error) {
      await authSeed.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { authSeed.release(); }

    // Insertar sesión expirada hace 2 horas
    const expiredSessionId = `sess_exp_${now}`;
    await pool.query(
      `INSERT INTO auth_sessions (id, tenant_id, user_id, refresh_token_hash, user_agent, expires_at, revoked, created_at)
       VALUES ($1, $2, $3, 'hash_exp', 'ExpiredSession', $4, FALSE, $5);`,
      [expiredSessionId, tenantId, studentB.id, now - 7200000, now - 10000000]
    );
    const userCountBeforeRetention = Number((await pool.query(
      'SELECT count(*)::int AS n FROM users WHERE tenant_id=$1', [tenantId])).rows[0].n);

    const purgeRes = await fetch(`${baseUrl}/api/v1/lifecycle/retention/purge-expired`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(purgeRes.status, 200, 'Admin debe poder ejecutar purga de retención');
    const purgeData = await purgeRes.json();
    assert.equal(purgeData.success, true);
    assert.ok(purgeData.purgedSessionsCount >= 1, 'Debe haber purgado al menos la sesión expirada');
    assert.ok(Number.isInteger(purgeData.purgedRosterPiiCount));
    assert.ok(Number.isInteger(purgeData.expiredRosterJobsCount));
    assert.ok(Number.isInteger(purgeData.expiredInvitationsCount));
    assert.equal(Number((await pool.query('SELECT count(*)::int AS n FROM users WHERE tenant_id=$1', [tenantId])).rows[0].n),
      userCountBeforeRetention, 'la retención no borra usuarios ni amplía la limpieza histórica');

    // Verificar que la sesión expirada ya no existe en la BD
    const checkExp = await pool.query(`SELECT * FROM auth_sessions WHERE id = $1;`, [expiredSessionId]);
    assert.equal(checkExp.rows.length, 0, 'Sesión expirada debe haber sido eliminada por la política de retención');
    const authCounterAfterInstitutionPurge = await authOwnerPool.query(
      'SELECT hit_count FROM public_auth_access.auth_access_attempts WHERE bucket_hash=$1', [authBucketHash]
    );
    assert.equal(authCounterAfterInstitutionPurge.rows.length, 1,
      'la retención institucional no ejecuta ni alcanza la purga global de intentos de autenticación');

    // Verificar evento de auditoría
    const auditPurge = await pool.query(
      `SELECT * FROM audit_events WHERE tenant_id = $1 AND action = 'RETENTION_PURGE_EXECUTED';`,
      [tenantId]
    );
    assert.ok(auditPurge.rows.length >= 1, 'Debe registrar evento de auditoría para la purga de retención');

    // La eliminación de la cuenta que cargó una fuente no elimina su blob ni sus fragmentos.
    const sharedFileId=`course_file_lc_${runId}`,sharedStorageKey=`course_blob_lc_${runId}.bin`;
    testBlobKeys.push(sharedStorageKey);
    const sharedBytes=Buffer.from('Archivo docente compartido por la asignatura para uso histórico.');
    await blobStore.put(sharedStorageKey,sharedBytes);
    await pool.query(`INSERT INTO files(id,tenant_id,uploaded_by,filename,mime_type,size_bytes,storage_key,created_at,sha256,course_subject_id)
      VALUES($1,$2,$3,'guia_curso.txt','text/plain',$4,$5,$6,$7,$8)`,
      [sharedFileId,tenantId,teacherUser.id,sharedBytes.length,sharedStorageKey,now,crypto.createHash('sha256').update(sharedBytes).digest('hex'),subjectId]);
    await pool.query('UPDATE knowledge_sources SET file_id=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,sourceId,sharedFileId]);
    const deleteTeacher=await fetch(`${baseUrl}/api/v1/lifecycle/delete-account`,{method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':'application/json'},body:JSON.stringify({userId:teacherUser.id})});
    assert.equal(deleteTeacher.status,200,'La baja del autor no debe fallar por una fuente compartida.');
    const retainedCourseFile=await pool.query('SELECT uploaded_by,course_subject_id FROM files WHERE tenant_id=$1 AND id=$2',[tenantId,sharedFileId]);
    assert.equal(retainedCourseFile.rows.length,1);
    assert.equal(retainedCourseFile.rows[0].uploaded_by,null,'La procedencia personal se anonimiza conservando el archivo del curso.');
    assert.equal(retainedCourseFile.rows[0].course_subject_id,subjectId);
    assert.equal(await blobStore.exists(sharedStorageKey),true,'El blob de curso se conserva.');
    assert.equal((await knowledgeRepo.listChunksBySource(tenantId,sourceId)).length,2,'Los fragmentos históricos siguen intactos.');

  } finally {
    let blobCleanupError;
    for(const key of testBlobKeys){
      try{
        await blobStore.delete(key);
        if(await blobStore.exists(key))blobCleanupError=new Error(`El blob temporal de prueba no se limpió: ${key}`);
      }catch(error){blobCleanupError=error;}
    }
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    await authOwnerPool.end();
    await closeDbPool();
    if(blobCleanupError)throw blobCleanupError;
  }
});
