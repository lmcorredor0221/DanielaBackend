import crypto from 'node:crypto';
import { seedE2EData } from './fixtures/seed.js';
import { test, expect } from './fixtures/test.js';
import { E2EHarness } from './fixtures/harness.js';
import { seedTenantAiConfig } from '../apps/api/test/helpers/tenant-ai-config.js';
import { withPlatformRuntimeRole } from '../apps/api/test/helpers/platform-role.js';
import { bootstrapPlatformAdmin } from '../apps/api/dist/security/platform-bootstrap.service.js';
import { PgPlatformTenantSettingsRepository } from '../apps/api/dist/infrastructure/pg/platform-tenant-settings.repo.js';

test.describe('IA01a estado de IA sin exposición de secretos', () => {
  let harness;
  let tenantA;
  let tenantB;
  let tokensA;
  let tokensB;
  const secretA = `IA01A-SECRET-A-${crypto.randomBytes(10).toString('hex')}`;
  const secretB = `IA01A-SECRET-B-${crypto.randomBytes(10).toString('hex')}`;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    process.env.AI_MODE = 'simulated';
    harness = new E2EHarness();
    await harness.start();
    const suffix = crypto.randomBytes(6).toString('hex');
    tenantA = `mt_ia_a_${suffix}`;
    tenantB = `mt_ia_b_${suffix}`;
    await harness.ensureTenant(tenantA);
    await harness.ensureTenant(tenantB);
    tokensA = await harness.createTokens(tenantA);
    tokensB = await harness.createTokens(tenantB);
    await seedTenantAiConfig(harness.pool, tenantA, {
      activeProvider: 'deepseek', deepseekApiKey: secretA,
      deepseekModel: 'fixture-deepseek-a', monthlyTokenLimit: 111111
    });
    await seedTenantAiConfig(harness.pool, tenantB, {
      activeProvider: 'openai', openaiApiKey: secretB,
      openaiModel: 'fixture-openai-b', monthlyTokenLimit: 222222
    });
    harness.resetRequestCounters();
  });

  test.afterAll(async () => {
    if (harness) await harness.stop();
  });

  test('IA02b-T04 / admin ve estado de solo lectura y docente consulta metadatos aislados por tenant', async ({ page, request }) => {
    test.setTimeout(90_000);
    await page.setExtraHTTPHeaders({ Authorization: `Bearer ${tokensA.admin}` });
    await page.goto(`${harness.webUrl}/#/admin/platform`);
    await expect(page.getByRole('tab', { name: 'Proveedores de IA y LLMs' })).toBeVisible();
    const initialConfigResponse = page.waitForResponse(response =>
      response.url().includes('/api/v1/ai/config') && response.request().method() === 'GET');
    await page.getByRole('tab', { name: 'Proveedores de IA y LLMs' }).click();

    const initialResponse = await initialConfigResponse;
    expect(initialResponse.status()).toBe(200);
    expect(initialResponse.headers()['cache-control']).toContain('no-store');
    const initialDto = await initialResponse.json();
    expect(initialDto.config.activeProvider).toBe('deepseek');
    expect(initialDto.config.monthlyTokenLimit).toBe(111111);
    expect(JSON.stringify(initialDto)).not.toContain(secretA);
    expect(JSON.stringify(initialDto)).not.toContain(secretA.slice(-6));
    expect(initialDto.config).not.toHaveProperty('last4');
    expect(initialDto.config).not.toHaveProperty('maskedKeys');

    await expect(page.getByText('solo de consulta')).toBeVisible();
    await expect(page.locator('input[type="password"]')).toHaveCount(0);
    const reloadResponse = page.waitForResponse(response =>
      response.url().includes('/api/v1/ai/config') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Actualizar' }).click();
    expect((await reloadResponse).status()).toBe(200);

    const teacherResult = await page.evaluate(async token => {
      const response = await fetch('/api/v1/ai/config', { headers: { Authorization: `Bearer ${token}` } });
      return { status: response.status, cacheControl: response.headers.get('cache-control'), body: await response.json() };
    }, tokensA.docente);
    expect(teacherResult.status).toBe(200);
    expect(teacherResult.cacheControl).toContain('no-store');
    expect(teacherResult.body.config.hasKey.deepseek).toBe(true);
    expect(JSON.stringify(teacherResult.body)).not.toContain(secretA);
    expect(JSON.stringify(teacherResult.body)).not.toContain(secretA.slice(-6));

    const tenantBIdentity = await request.get(`${harness.apiUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${tokensB.admin}` }
    });
    expect(tenantBIdentity.status()).toBe(200);
    expect((await tenantBIdentity.json()).tenantId).toBe(tenantB);
    const tenantBResponse = await request.get(`${harness.apiUrl}/api/v1/ai/config`, {
      headers: { Authorization: `Bearer ${tokensB.admin}` }
    });
    expect(tenantBResponse.status()).toBe(200);
    const tenantBResult = await tenantBResponse.json();
    expect(tenantBResult.config.activeProvider).toBe('openai');
    expect(tenantBResult.config.openaiModel).toBe('fixture-openai-b');
    expect(tenantBResult.config.monthlyTokenLimit).toBe(222222);
    expect(JSON.stringify(tenantBResult)).not.toContain(secretA);
    expect(JSON.stringify(tenantBResult)).not.toContain(secretB);
    // A class, planning parameters or a provider preference cannot authorize a foreign draft.
    const seed=await seedE2EData(harness.pool,tenantA);
    const owner=await harness.createTokens(tenantA,{docenteId:seed.teacher1.id});
    const created=await request.post(`${harness.apiUrl}/api/v1/authoring/drafts`,{
      headers:{Authorization:`Bearer ${owner.docente}`},
      data:{subjectId:seed.subjectId,title:'Orientación de A',publication:{targetSectionIds:[seed.section1Id],evalMode:'Manual',isGraded:false,weight:0},
        config:{creationMode:'AI',language:'en',evalMode:'Manual',phases:[]}}
    });
    expect(created.ok()).toBeTruthy();
    const {draft}=await created.json();
    expect(draft.config.language).toBe('en');
    const foreign = await request.get(`${harness.apiUrl}/api/v1/authoring/drafts/${draft.id}`, {
      headers: {Authorization: `Bearer ${tokensB.docente}`}
    });
    expect([403,404]).toContain(foreign.status());
    expect(await foreign.text()).not.toContain(secretA);
    expect(await foreign.text()).not.toContain('Orientación de A');
    expect(harness.getAiRequestCount()).toBe(0);
    expect(harness.getIdpRequestCount()).toBe(0);
  });

  test('IA03b3-T05 / runtime y consola global conservan aislamiento tras retirar columnas legacy', async ({ page, request }) => {
    test.setTimeout(120_000);
    const controlSchema = process.env.E2E_PLATFORM_SCHEMA;
    expect(controlSchema).toBeTruthy();
    const suffix = crypto.randomBytes(5).toString('hex');
    const platformAccount = { username: `ia04_admin_${suffix}`, password: `IA04-local-${suffix}-password!` };
    await withPlatformRuntimeRole(process.env.TEST_DATABASE_URL, controlSchema, async ({ pool }) => {
      const principal = await bootstrapPlatformAdmin(pool, controlSchema, { action: 'create', ...platformAccount });
      const repository = new PgPlatformTenantSettingsRepository(pool, controlSchema);
      const before = await repository.getAiConfig(principal.principalId, tenantA);
      expect(before.status).not.toBe('NOT_FOUND');
      expect(before.version).toBeGreaterThan(0);
      const updated = await repository.updateAiConfig({ actorId: principal.principalId, tenantId: tenantA,
        expectedVersion: Number(before.version), configId: `ia04_${suffix}`,
        patch: { deepseek_model: 'fixture-deepseek-a-rotated', temperature: 0.45 }, now: Date.now() + 10 });
      expect(updated.status).not.toBe('VERSION_CONFLICT');
      expect(Number(updated.version)).toBe(Number(before.version) + 1);
    });

    // Reload through the real tenant UI/API after a platform capability changed A.
    await page.setExtraHTTPHeaders({ Authorization: `Bearer ${tokensA.admin}` });
    await page.goto(`${harness.webUrl}/#/admin/platform`);
    await page.getByRole('tab', { name: 'Proveedores de IA y LLMs' }).click();
    const reloadResponse = page.waitForResponse(response =>
      response.url().includes('/api/v1/ai/config') && response.request().method() === 'GET');
    await page.getByRole('button', { name: 'Actualizar' }).click();
    const refreshed = await reloadResponse;
    expect(refreshed.status()).toBe(200);
    const refreshedDto = await refreshed.json();
    expect(refreshedDto.config.deepseekModel).toBe('fixture-deepseek-a-rotated');
    expect(refreshedDto.config.temperature).toBe(0.45);
    expect(JSON.stringify(refreshedDto)).not.toContain(secretA);

    // Tenant roles may read status, but their legacy write route is explicitly denied.
    for (const token of [tokensA.admin, tokensA.docente]) {
      const denied = await request.put(`${harness.apiUrl}/api/v1/ai/config`, {
        headers: { Authorization: `Bearer ${token}` },
        data: { deepseekApiKey: 'IA04-forbidden-credential-must-not-persist' }
      });
      expect(denied.status()).toBe(403);
      const deniedBody = await denied.json();
      expect(deniedBody.code).toBe('PLATFORM_ADMIN_REQUIRED');
      expect(JSON.stringify(deniedBody)).not.toContain('IA04-forbidden-credential-must-not-persist');
    }

    const tenantBResponse = await request.get(`${harness.apiUrl}/api/v1/ai/config`, {
      headers: { Authorization: `Bearer ${tokensB.admin}` }
    });
    expect(tenantBResponse.status()).toBe(200);
    const tenantBDto = await tenantBResponse.json();
    expect(tenantBDto.config.activeProvider).toBe('openai');
    expect(tenantBDto.config.openaiModel).toBe('fixture-openai-b');
    expect(tenantBDto.config.monthlyTokenLimit).toBe(222222);
    expect(tenantBDto.config.deepseekModel).not.toBe('fixture-deepseek-a-rotated');
    expect(JSON.stringify(tenantBDto)).not.toContain(secretA);
    expect(harness.getAiRequestCount()).toBe(0);
    expect(harness.getIdpRequestCount()).toBe(0);
  });
});
