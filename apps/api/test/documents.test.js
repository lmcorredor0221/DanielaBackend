import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { issueTestAccessToken } from './helpers/session-token.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { User } from '@plataforma/domain';

function createSyntheticZip(name, compData, uncompSize, compSize) {
  const localHeader = Buffer.alloc(30 + name.length);
  localHeader.writeUInt32LE(0x04034b50, 0);
  localHeader.writeUInt16LE(20, 4);
  localHeader.writeUInt16LE(0, 6);
  localHeader.writeUInt16LE(8, 8);
  localHeader.writeUInt16LE(0, 10);
  localHeader.writeUInt16LE(0, 12);
  localHeader.writeUInt32LE(0, 14);
  localHeader.writeUInt32LE(compSize, 18);
  localHeader.writeUInt32LE(uncompSize, 22);
  localHeader.writeUInt16LE(name.length, 26);
  localHeader.writeUInt16LE(0, 28);
  localHeader.write(name, 30);

  const cdOffset = localHeader.length + compData.length;
  const cdHeader = Buffer.alloc(46 + name.length);
  cdHeader.writeUInt32LE(0x02014b50, 0);
  cdHeader.writeUInt16LE(20, 4);
  cdHeader.writeUInt16LE(20, 6);
  cdHeader.writeUInt16LE(0, 8);
  cdHeader.writeUInt16LE(8, 10);
  cdHeader.writeUInt16LE(0, 12);
  cdHeader.writeUInt16LE(0, 14);
  cdHeader.writeUInt32LE(0, 16);
  cdHeader.writeUInt32LE(compSize, 20);
  cdHeader.writeUInt32LE(uncompSize, 24);
  cdHeader.writeUInt16LE(name.length, 28);
  cdHeader.writeUInt16LE(0, 30);
  cdHeader.writeUInt16LE(0, 32);
  cdHeader.writeUInt16LE(0, 34);
  cdHeader.writeUInt16LE(0, 36);
  cdHeader.writeUInt32LE(0, 38);
  cdHeader.writeUInt32LE(0, 42);
  cdHeader.write(name, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdHeader.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([localHeader, compData, cdHeader, eocd]);
}

function createMinimalDocx(textContent) {
  const xmlContent = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
      <w:r><w:t>Guía de Algoritmos y Estructuras</w:t></w:r>
    </w:p>
    <w:p>
      <w:r><w:t>${textContent}</w:t></w:r>
    </w:p>
  </w:body>
</w:document>`;

  const compData = zlib.deflateRawSync(Buffer.from(xmlContent, 'utf-8'));
  return createSyntheticZip('word/document.xml', compData, Buffer.byteLength(xmlContent), compData.length);
}

test('T094 - Zip-bomb defensas, PDF malformado y DOCX válido', async (t) => {
  const pool = getDbPool();
  const userRepo = new PgUserRepository(pool);
  const tenantId = 'inst_andina';
  const now = Date.now();

  await pool.query(
    `INSERT INTO tenants (id, slug, name, domain, status, created_at, updated_at)
     VALUES ($1, 'andina-test', 'Andina test', 'andina.test', 'ACTIVE', $2, $2)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId, now]
  );

  const teacher = new User(
    'usr_doc_t094_1',
    tenantId,
    'docente_t094@andina.edu',
    'Docente Ingesta Segura',
    'docente',
    'local',
    'ACTIVE',
    now
  );
  await userRepo.save(teacher);

  await pool.query(
    `INSERT INTO faculties (id, tenant_id, code, name)
     VALUES ('fac_doc_t094', $1, 'DOC', 'Facultad de pruebas')
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId]
  );
  await pool.query(
    `INSERT INTO academic_periods (id, tenant_id, name, current, start_date, end_date)
     VALUES ('per_doc_t094', $1, '2026-T094', TRUE, $2, $3)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId, now, now + 10000000]
  );
  await pool.query(
    `INSERT INTO subjects (id, tenant_id, faculty_id, code, name, credits)
     VALUES ('sub_doc_t094', $1, 'fac_doc_t094', 'DOC094', 'Estructuras de Datos', 3)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId]
  );
  await pool.query(
    `INSERT INTO class_sections (id, tenant_id, subject_id, group_name, period_id, schedule, teacher_id)
     VALUES ('sec_doc_t094', $1, 'sub_doc_t094', 'T094', 'per_doc_t094', '[]', $2)
     ON CONFLICT (id) DO NOTHING;`,
    [tenantId, teacher.id]
  );

  const tokenTeacher = await issueTestAccessToken(pool, {
    sub: teacher.id,
    tid: teacher.tenantId,
    role: teacher.role,
    email: teacher.email
  });

  const documentDraft = await new AuthoringDraftService(pool).create(
    { tenantId, userId: teacher.id, role: 'docente' },
    { subjectId: 'sub_doc_t094', title: 'Taller de ingesta T094', config: { creationMode: 'DOCUMENT' }, publication: {} }
  );

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const validParagraph = 'Este es el contenido fundamental del taller pedagógico sobre grafos, matrices de adyacencia y algoritmos de recorrido en profundidad.';
  const validDocxBuf = createMinimalDocx(validParagraph);

  try {
    await t.test('1. DOCX válido parseado y persistido en knowledge_chunks', async () => {
      const docxRes = await fetch(`${baseUrl}/api/v1/authoring/parse-document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenTeacher}`
        },
        body: JSON.stringify({
          documentBase64: validDocxBuf.toString('base64'),
          fileName: 'guia_algoritmos.docx',
          subjectName: 'Estructuras de Datos',
          subjectId: 'sub_doc_t094',
          persistChunks: true,
          draftId: documentDraft.id,
          baseRevision: documentDraft.revision
        })
      });

      assert.equal(docxRes.status, 200, 'Debe procesar DOCX válido con 200 OK');
      const docxData = await docxRes.json();
      assert.equal(docxData.success, true);
      assert.equal(docxData.status, 'COMPLETED');
      assert.ok(docxData.jobId.startsWith('job_doc_'), 'Debe retornar un jobId');
      assert.ok(docxData.extractedCharacters >= 40, 'Debe haber extraído caracteres suficientes');
      assert.ok(docxData.chunks.length > 0, 'Debe haber generado chunks');
      assert.ok(docxData.persistedChunksCount > 0, 'Debe haber persistido chunks en knowledge_chunks');

      const dbChunks = await pool.query(
        'SELECT * FROM knowledge_chunks WHERE tenant_id = $1 AND source_id = $2;',
        [tenantId, docxData.sourceId]
      );
      assert.ok(dbChunks.rows.length >= 1, 'Debe haber filas en knowledge_chunks');
    });

    await t.test('2. Zip-bomb (>= 1 GB expandido) es rechazado de forma segura', async () => {
      const dummyComp = zlib.deflateRawSync(Buffer.alloc(1024, 0));
      const zipBombBuf = createSyntheticZip('bomb.txt', dummyComp, 1024 * 1024 * 1024, dummyComp.length);

      const bombRes = await fetch(`${baseUrl}/api/v1/authoring/parse-document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenTeacher}`
        },
        body: JSON.stringify({
          documentBase64: zipBombBuf.toString('base64'),
          fileName: 'ataque_zipbomb.docx',
          subjectId: 'sub_doc_t094'
        })
      });

      assert.equal(bombRes.status, 400, 'Zip-bomb debe ser rechazado con 400');
      const bombData = await bombRes.json();
      assert.equal(bombData.success, false);
      assert.equal(bombData.status, 'FAILED');
      assert.ok(
        bombData.error.toLowerCase().includes('zip-bomb') || bombData.error.toLowerCase().includes('límite') || bombData.error.toLowerCase().includes('excede'),
        `Error de zip-bomb descriptivo: ${bombData.error}`
      );
    });

    await t.test('3. PDF malformado genera error controlado', async () => {
      const corruptPdfBuf = Buffer.from('%PDF-1.4\n%%EOF_CORRUPTED_STREAM_BAD_TABLE');

      const pdfRes = await fetch(`${baseUrl}/api/v1/authoring/parse-document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${tokenTeacher}`
        },
        body: JSON.stringify({
          documentBase64: corruptPdfBuf.toString('base64'),
          fileName: 'documento_corrupto.pdf',
          subjectId: 'sub_doc_t094'
        })
      });

      assert.equal(pdfRes.status, 400, 'PDF corrupto debe responder 400');
      const pdfData = await pdfRes.json();
      assert.equal(pdfData.success, false);
      assert.equal(pdfData.status, 'FAILED');
      assert.ok(pdfData.error.length > 0);
    });

    await t.test('4. Sin autenticación y rol no docente son bloqueados', async () => {
      const unauthRes = await fetch(`${baseUrl}/api/v1/authoring/parse-document`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          documentBase64: validDocxBuf.toString('base64'),
          fileName: 'guia.docx'
        })
      });
      assert.equal(unauthRes.status, 401, 'Debe requerir autenticación (401)');

      await userRepo.save(new User(
        'usr_est_t094', tenantId, 'estudiante_t094@andina.edu', 'Estudiante Ingesta Segura', 'estudiante', 'local', 'ACTIVE', now
      ));
      const studentToken = await issueTestAccessToken(pool, {
        sub: 'usr_est_t094',
        tid: tenantId,
        role: 'estudiante',
        email: 'estudiante@andina.edu'
      });

      console.log('Testing forbidden with student token...');
      const forbiddenRes = await fetch(`${baseUrl}/api/v1/authoring/parse-document`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${studentToken}`
        },
        body: JSON.stringify({
          documentBase64: validDocxBuf.toString('base64'),
          fileName: 'guia.docx'
        })
      });
      console.log('Forbidden status:', forbiddenRes.status);
      assert.equal(forbiddenRes.status, 403, 'Rol estudiante debe ser rechazado con 403');
    });

  } finally {
    server.close();
    await closeDbPool();
  }
});
