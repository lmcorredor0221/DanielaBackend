import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { app } from '../dist/server.js';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { createSession } from '../dist/security/sessions.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';
import { PromptRegistry } from '@plataforma/agents';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const routesDir = path.resolve(__dirname, '../src/routes');

test('T066 - Retiro de endpoints públicos /ai/complete y /ai/evaluate, gobernanza de prompts y gate G2', async () => {
  // 1. Verificación estática Gate G2: ausente provider.complete( en apps/api/src/routes
  const routeFiles = fs.readdirSync(routesDir).filter((f) => f.endsWith('.ts'));
  for (const file of routeFiles) {
    const content = fs.readFileSync(path.join(routesDir, file), 'utf8');
    assert.equal(
      content.includes('provider.complete('),
      false,
      `Archivo ${file} no debe contener llamadas directas a provider.complete(`
    );
  }

  // 2. Verificación de registro de prompts con id, versión y derivación de cacheKey
  const authoringPrompt = PromptRegistry.get('authoring:curriculum_extraction');
  assert.ok(authoringPrompt, 'authoring:curriculum_extraction debe estar registrado');
  assert.equal(authoringPrompt.version, '1.0.0');
  const authKey = authoringPrompt.deriveCacheKey({ tenantId: 'inst_test', fileName: 'silabo.pdf' });
  assert.ok(authKey.includes('authoring_curr_inst_test'));

  const tutorPrompt = PromptRegistry.get('tutor:socratic_guidance');
  assert.ok(tutorPrompt, 'tutor:socratic_guidance debe estar registrado');
  assert.equal(tutorPrompt.version, '2.0.0');
  const tutorKey = tutorPrompt.deriveCacheKey({ sectionId: 'sec_101', workshopId: 'ws_frac' });
  assert.ok(tutorKey.includes('tutor_socratic_WORKSHOP_SUPPORT_sec_101_ws_frac'));

  const evaluatorPrompt = PromptRegistry.get('evaluator:forensic_extraction');
  assert.ok(evaluatorPrompt, 'evaluator:forensic_extraction debe estar registrado');
  assert.equal(evaluatorPrompt.version, '1.0.0');
  const evalKey = evaluatorPrompt.deriveCacheKey({ workshopId: 'ws_demo' });
  assert.ok(evalKey.includes('eval_forensic_ws_demo'));

  // 3. Verificación de endpoints HTTP con servidor Express
  let server;
  try {
    const pool = getDbPool();
    const userRepo = new PgUserRepository(pool);
    const now = Date.now();
    const runId = `${now}_${Math.random().toString(36).slice(2, 6)}`;
    const tenantId = 'inst_andina';

    const adminUser = new User(
      `usr_adm_airoutes_${runId}`,
      tenantId,
      `adm_airoutes_${runId}@andina.edu`,
      'Admin AiRoutes',
      'admin',
      'local',
      'ACTIVE',
      now
    );
    const studentUser = new User(
      `usr_est_airoutes_${runId}`,
      tenantId,
      `est_airoutes_${runId}@andina.edu`,
      'Estudiante AiRoutes',
      'estudiante',
      'local',
      'ACTIVE',
      now
    );

    await userRepo.save(adminUser);
    await userRepo.save(studentUser);

    const policy = await pool.query('SELECT version FROM platform_control.tenant_auth_policies WHERE tenant_id=$1', [tenantId]);
    assert.equal(policy.rowCount, 1, 'el fixture debe tener política LOCAL persistida');
    const adminSession = await createSession(pool, { tenantId, userId:adminUser.id, authMethod:'LOCAL', authPolicyVersion:policy.rows[0].version });
    const studentSession = await createSession(pool, { tenantId, userId:studentUser.id, authMethod:'LOCAL', authPolicyVersion:policy.rows[0].version });
    const adminToken = await signAccessToken({ sub:adminUser.id, tid:tenantId, role:'admin', email:adminUser.email, sid:adminSession.session.id });
    const studentToken = await signAccessToken({ sub:studentUser.id, tid:tenantId, role:'estudiante', email:studentUser.email, sid:studentSession.session.id });

    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // A. POST /api/v1/ai/complete DEBE retornar 404 (retirado)
    const completeRes = await fetch(`${baseUrl}/api/v1/ai/complete`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ userPrompt: 'test prompt' })
    });
    assert.equal(completeRes.status, 404, '/api/v1/ai/complete debe responder 404 Not Found');

    // B. POST /api/v1/ai/evaluate DEBE retornar 404 (retirado)
    const evaluateRes = await fetch(`${baseUrl}/api/v1/ai/evaluate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ studentResponse: 'test response' })
    });
    assert.equal(evaluateRes.status, 404, '/api/v1/ai/evaluate debe responder 404 Not Found');

    // C. GET /api/v1/ai/info DEBE funcionar (200)
    const infoRes = await fetch(`${baseUrl}/api/v1/ai/info`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(infoRes.status, 200);
    const infoData = await infoRes.json();
    assert.ok(infoData.activeProvider);
    assert.ok(infoData.promptCachingStatus);

    // D. GET /api/v1/ai/config: requiere permiso ai_config:read (Admin => 200, Estudiante => 403)
    const configAdminRes = await fetch(`${baseUrl}/api/v1/ai/config`, {
      headers: { Authorization: `Bearer ${adminToken}` }
    });
    assert.equal(configAdminRes.status, 200, 'Admin debe poder consultar ai config');

    const configStudentRes = await fetch(`${baseUrl}/api/v1/ai/config`, {
      headers: { Authorization: `Bearer ${studentToken}` }
    });
    assert.equal(configStudentRes.status, 403, 'Estudiante no debe tener acceso a ai config (403)');

    // E. Tenant aliases may not write/test provider settings; test calls belong to the global platform console.
    const saveAdminRes = await fetch(`${baseUrl}/api/v1/ai/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ activeProvider: 'openai' })
    });
    assert.equal(saveAdminRes.status, 403, 'El administrador institucional ya no escribe configuración técnica de IA');
    assert.equal((await saveAdminRes.json()).code, 'PLATFORM_ADMIN_REQUIRED');

    const testAdminRes = await fetch(`${baseUrl}/api/v1/ai/test-connection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminToken}`
      },
      body: JSON.stringify({ providerName: 'deepseek', model: 'deepseek-chat' })
    });
    assert.equal(testAdminRes.status, 403, 'La prueba directa sin gateway/cuota queda bloqueada para tenant admin');

    const testStudentRes = await fetch(`${baseUrl}/api/v1/ai/test-connection`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${studentToken}`
      },
      body: JSON.stringify({ providerName: 'deepseek' })
    });
    assert.equal(testStudentRes.status, 403, 'Estudiante debe recibir 403 en test-connection');
  } finally {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
    await closeDbPool();
  }
});
