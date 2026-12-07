import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { config } from '../dist/config.js';
import { closeDbPool } from '../dist/db/pool.js';
import { withTenant } from '../dist/db/tenant-context.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession } from '../dist/security/sessions.js';
import { generateSignedDownloadToken } from '../dist/application/files/file-crypto.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';
import { withAppRuntimeRole } from './helpers/app-role.js';

test('T093 - Almacenamiento seguro cifrado (AES-GCM), MIME real, topes y descargas firmadas', async () => {
  let server;
  let pool;
  let testBlobDir;
  let runId;
  const tenantId = 'inst_andina';
  const originalBlobStoragePath = process.env.BLOB_STORAGE_PATH;
  try {
    pool = new pg.Pool({ connectionString: config.DATABASE_URL, max: 3 });
    const userRepo = new PgUserRepository(pool);
    const now = Date.now();
    runId = `${now}_${Math.random().toString(36).slice(2, 6)}`;

    const teacher = new User(
      `usr_doc_fl_${runId}`,
      tenantId,
      `doc_fl_${runId}@andina.edu`,
      'Docente Archivos',
      'docente',
      'local',
      'ACTIVE',
      now
    );
    const admin = new User(
      `usr_adm_fl_${runId}`,
      tenantId,
      `adm_fl_${runId}@andina.edu`,
      'Admin Archivos',
      'admin',
      'local',
      'ACTIVE',
      now
    );
    await userRepo.save(teacher);
    await userRepo.save(admin);
    const courseSubjectId=`sub_fl_${runId}`,courseFacultyId=`fac_fl_${runId}`;
    await withTenant(pool,tenantId,async client=>{
      await client.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,'Facultad archivos') ON CONFLICT DO NOTHING`,[courseFacultyId,tenantId,courseFacultyId]);
      await client.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$4,'Curso archivos',3,'{}') ON CONFLICT DO NOTHING`,[courseSubjectId,tenantId,courseFacultyId,courseSubjectId]);
    });

    const teacherSession = await createSession(pool, {
      tenantId,
      userId: teacher.id,
      authMethod: 'LOCAL',
      authPolicyVersion: 1
    });
    const adminSession = await createSession(pool, {
      tenantId,
      userId: admin.id,
      authMethod: 'LOCAL',
      authPolicyVersion: 1
    });
    const teacherToken = await signAccessToken({
      sub: teacher.id,
      tid: tenantId,
      role: 'docente',
      sid: teacherSession.session.id,
      email: teacher.email
    });
    const adminToken = await signAccessToken({sub:admin.id,tid:tenantId,role:'admin',sid:adminSession.session.id,email:admin.email});

    const schemaName = (await pool.query('SELECT current_schema() AS schema')).rows[0].schema;
    const originalConfig = { databaseUrl: config.DATABASE_URL, appDatabaseUrl: config.APP_DATABASE_URL };
    const originalEnv = Object.fromEntries(['DATABASE_URL', 'TEST_DATABASE_URL', 'APP_DATABASE_URL'].map(key => [key, process.env[key]]));
    await withAppRuntimeRole(config.DATABASE_URL, schemaName, async ({ databaseUrl }) => {
    config.DATABASE_URL = databaseUrl;
    config.APP_DATABASE_URL = databaseUrl;
    process.env.DATABASE_URL = databaseUrl;
    process.env.TEST_DATABASE_URL = databaseUrl;
    process.env.APP_DATABASE_URL = databaseUrl;
    try {
    testBlobDir = fs.mkdtempSync(path.join(os.tmpdir(), `ap10-files-${runId}-`));
    process.env.BLOB_STORAGE_PATH = testBlobDir;
    const { app } = await import('../dist/server.js');
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Helper para generar payload multipart/form-data
    function createMultipartBody(boundary, filename, mimeType, contentBuffer) {
      const header = Buffer.from(
        `--${boundary}\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
        `Content-Type: ${mimeType}\r\n\r\n`
      );
      const footer = Buffer.from(`\r\n--${boundary}--\r\n`);
      return Buffer.concat([header, contentBuffer, footer]);
    }

    // -------------------------------------------------------------
    // PRUEBA 1: Tipo MIME falso (claimed: application/pdf, real: exe/binario) => 415
    // -------------------------------------------------------------
    const fakePdfBoundary = `----WebKitFormBoundary${Date.now()}`;
    // Binario aleatorio sin firma PDF
    const fakeContent = Buffer.from([0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07]);
    const fakeBody = createMultipartBody(fakePdfBoundary, 'falso.pdf', 'application/pdf', fakeContent);

    const fakeRes = await fetch(`${baseUrl}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': `multipart/form-data; boundary=${fakePdfBoundary}`
      },
      body: fakeBody
    });

    assert.equal(fakeRes.status, 415, 'Tipo de archivo inconsistente con firma mágica debe responder 415');

    // -------------------------------------------------------------
    // PRUEBA 2: Archivo supera el tope permitido (> 10 MB para PDF o > 2 MB para texto) => 413
    // -------------------------------------------------------------
    const bigBoundary = `----WebKitFormBoundary${Date.now()}`;
    // Texto de 2.5 MB (límite texto: 2 MB)
    const bigContent = Buffer.alloc(2.5 * 1024 * 1024, 0x41); // 'A'
    const bigBody = createMultipartBody(bigBoundary, 'grande.txt', 'text/plain', bigContent);

    const bigRes = await fetch(`${baseUrl}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': `multipart/form-data; boundary=${bigBoundary}`
      },
      body: bigBody
    });

    assert.equal(bigRes.status, 413, 'Archivo mayor al tope debe responder 413');

    // -------------------------------------------------------------
    // PRUEBA 3: Subida exitosa de PDF válido con firma mágica %PDF-
    // -------------------------------------------------------------
    const validBoundary = `----WebKitFormBoundary${Date.now()}`;
    const validPdfContent = Buffer.from('%PDF-1.4\n%...\nHello secure encrypted PDF\n%%EOF');
    const validBody = createMultipartBody(validBoundary, 'guia.pdf', 'application/pdf', validPdfContent);

    const uploadRes = await fetch(`${baseUrl}/api/v1/files/upload`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${teacherToken}`,
        'Content-Type': `multipart/form-data; boundary=${validBoundary}`
      },
      body: validBody
    });

    assert.equal(uploadRes.status, 201, 'Subida válida debe responder 201 Created');
    const uploadData = await uploadRes.json();
    assert.equal(uploadData.success, true);
    assert.equal(uploadData.file.encrypted, true);
    assert.equal(uploadData.file.cipher, 'AES-256-GCM');
    assert.ok(uploadData.file.downloadUrl);

    // Las cargas del repositorio deduplican por curso + hash aun si cambia el nombre.
    const courseBoundaryA=`----CourseKnowledge${Date.now()}A`,courseBoundaryB=`----CourseKnowledge${Date.now()}B`;
    const courseUploadA=await fetch(`${baseUrl}/api/v1/files/upload?courseSubjectId=${courseSubjectId}`,{
      method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':`multipart/form-data; boundary=${courseBoundaryA}`},
      body:createMultipartBody(courseBoundaryA,'guia-curso-a.pdf','application/pdf',validPdfContent)
    });
    assert.equal(courseUploadA.status,201,'Primera carga del curso crea el blob canónico');
    const courseFileA=await courseUploadA.json();
    const courseUploadB=await fetch(`${baseUrl}/api/v1/files/upload?courseSubjectId=${courseSubjectId}`,{
      method:'POST',headers:{Authorization:`Bearer ${adminToken}`,'Content-Type':`multipart/form-data; boundary=${courseBoundaryB}`},
      body:createMultipartBody(courseBoundaryB,'guia-curso-renombrada.pdf','application/pdf',validPdfContent)
    });
    assert.equal(courseUploadB.status,200,'Repetir el contenido en el mismo curso reutiliza el archivo');
    const courseFileB=await courseUploadB.json();
    assert.equal(courseFileB.reused,true);
    assert.equal(courseFileB.file.id,courseFileA.file.id);
    const courseFileCount=await pool.query(`SELECT count(*)::int AS count FROM files WHERE tenant_id=$1 AND course_subject_id=$2 AND sha256=$3`,[tenantId,courseSubjectId,courseFileA.file.sha256]);
    assert.equal(courseFileCount.rows[0].count,1,'No hay blob duplicado en el curso');

    // -------------------------------------------------------------
    // PRUEBA 4: Verificar que el contenido almacenado en disco está realmente CIFRADO
    // -------------------------------------------------------------
    const storageKey = uploadData.file.storageKey;
    const safeKey = storageKey.replace(/\.\./g, '').replace(/[\\/]/g, '_');
    const diskPath = path.join(testBlobDir, safeKey);

    assert.ok(fs.existsSync(diskPath), 'El archivo físico debe existir en storage/blobs');
    const diskContent = fs.readFileSync(diskPath);

    // En disco NO debe aparecer el texto plano original "%PDF-1.4" ni "Hello secure"
    assert.equal(diskContent.includes(Buffer.from('Hello secure encrypted PDF')), false, 'El contenido en disco debe estar cifrado');
    assert.equal(diskContent.includes(Buffer.from('%PDF-1.4')), false, 'La cabecera PDF en disco debe estar cifrada');

    // -------------------------------------------------------------
    // PRUEBA 5: Descarga mediante URL firmada válida
    // -------------------------------------------------------------
    const downloadRes = await fetch(`${baseUrl}${uploadData.file.downloadUrl}`);
    assert.equal(downloadRes.status, 200, 'Descarga con token firmado válido debe responder 200');
    const downloadedBuffer = Buffer.from(await downloadRes.arrayBuffer());
    assert.deepEqual(downloadedBuffer, validPdfContent, 'El archivo descargado y descifrado debe coincidir byte a byte');

    // -------------------------------------------------------------
    // PRUEBA 6: Descarga con token expirado y token firmado manipulado => 403 Forbidden
    // -------------------------------------------------------------
    const expiredToken = generateSignedDownloadToken(storageKey, Date.now() - 10000);
    const expiredRes = await fetch(`${baseUrl}/api/v1/files/download/${uploadData.file.id}?token=${expiredToken}`);
    assert.equal(expiredRes.status, 403, 'Descarga con token expirado debe responder 403 Forbidden');
    const validToken = new URL(uploadData.file.downloadUrl, baseUrl).searchParams.get('token');
    const [tokenExpiry, tokenSignature] = validToken.split(':');
    const tamperedSignature = `${tokenSignature.slice(0, -1)}${tokenSignature.endsWith('0') ? '1' : '0'}`;
    const tamperedRes = await fetch(`${baseUrl}/api/v1/files/download/${uploadData.file.id}?token=${tokenExpiry}:${tamperedSignature}`);
    assert.equal(tamperedRes.status, 403, 'Descarga con firma manipulada debe responder 403 Forbidden');
    } finally {
      if (server) {
        server.closeAllConnections?.();
        server.close();
        server = undefined;
      }
      await closeDbPool();
      if (originalBlobStoragePath === undefined) delete process.env.BLOB_STORAGE_PATH;
      else process.env.BLOB_STORAGE_PATH = originalBlobStoragePath;
      if (testBlobDir) fs.rmSync(testBlobDir, { recursive: true, force: true });
      config.DATABASE_URL = originalConfig.databaseUrl;
      config.APP_DATABASE_URL = originalConfig.appDatabaseUrl;
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    });

  } finally {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    await closeDbPool();
    if (pool && runId) {
      try {
        const testUserIds = [`usr_doc_fl_${runId}`, `usr_adm_fl_${runId}`];
        await withTenant(pool, tenantId, async client => {
          const targetFileIds = (await client.query(
            'SELECT id FROM files WHERE tenant_id=$1 AND uploaded_by=ANY($2::text[])',
            [tenantId, testUserIds]
          )).rows.map(row => row.id);
          if (targetFileIds.length) {
            await client.query(`DELETE FROM knowledge_source_bindings
              WHERE tenant_id=$1 AND source_id IN (
                SELECT id FROM knowledge_sources WHERE tenant_id=$1 AND file_id=ANY($2::text[])
              )`, [tenantId, targetFileIds]);
            await client.query('DELETE FROM knowledge_sources WHERE tenant_id=$1 AND file_id=ANY($2::text[])', [tenantId, targetFileIds]);
            await client.query('DELETE FROM files WHERE tenant_id=$1 AND id=ANY($2::text[])', [tenantId, targetFileIds]);
          }
        });
      } catch {}
    }
    if (pool) await pool.end();
  }
});
