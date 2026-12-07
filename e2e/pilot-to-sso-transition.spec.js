import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { seedE2EData } from './fixtures/seed.js';
import { createOidcTestIdp } from '../apps/api/test/helpers/oidc-test-idp.js';
import { encrypt } from '../apps/api/dist/security/crypto.js';
import { config as apiConfig } from '../apps/api/dist/config.js';

test.describe('PA15-T02: piloto manual a SSO conserva identidad e historia', () => {
  test.describe.configure({ mode: 'serial' });
  let harness, idp, idpUrl, seeded, tenantA, tenantB, admin, adminToken, targetB, originalEnv, originalOrigins;
  let providerId, targetEmail, fixturePrefix;

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    const keys = ['APP_KEK','AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID',
      'AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','PUBLIC_AUTH_ORIGIN'];
    originalEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    originalOrigins = apiConfig.ALLOWED_ORIGINS;
    process.env.NODE_ENV = 'test';
    process.env.AUTH_MODE = 'local';
    process.env.ENABLE_DEMO_ENDPOINTS = 'false';
    process.env.APP_KEK = 'PA15 E2E disposable fixture key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'false';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa15e2e: crypto.randomBytes(32).toString('hex') });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa15e2e';
    apiConfig.AUTH_MODE = 'local';
    apiConfig.ENABLE_DEMO_ENDPOINTS = 'false';

    harness = new E2EHarness();
    await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN = harness.webUrl;
    apiConfig.ALLOWED_ORIGINS = [...new Set(`${apiConfig.ALLOWED_ORIGINS},${harness.webUrl}`
      .split(',').map(value => value.trim()).filter(Boolean))].join(',');

    const suffix = crypto.randomBytes(4).toString('hex');
    tenantA = `pa15a_${suffix}`;
    tenantB = `pa15b_${suffix}`;
    fixturePrefix = `pa15_${suffix}`;
    await Promise.all([harness.ensureTenant(tenantA), harness.ensureTenant(tenantB)]);
    seeded = await seedE2EData(harness.pool, tenantA, { prefix: fixturePrefix });
    targetEmail = `student-${suffix}@campus.test`;
    await harness.pool.query('UPDATE users SET email=$3 WHERE tenant_id=$1 AND id=$2',
      [tenantA, seeded.student1.id, targetEmail]);
    targetB = { id: `pa15buser_${suffix}` };
    admin = { id: `pa15admin_${suffix}`, email: `pa15admin-${suffix}@example.test` };
    const now = Date.now();
    await harness.pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
      VALUES($1,$2,$3,'Admin PA15','admin','local','ACTIVE',$4),
            ($5,$6,$7,'Student B','estudiante','local','ACTIVE',$4)`,
      [admin.id, tenantA, admin.email, now, targetB.id, tenantB, targetEmail]);

    idp = await createOidcTestIdp({ clientId: `pa15-client-${suffix}`, clientSecret: `pa15-secret-${suffix}` });
    idp.setClaims({ sub: `pa15-stable-sub-${suffix}`, email: targetEmail, email_verified: true, name: 'PA15 student' });
    idpUrl = (await idp.listen()).url;
    providerId = `pa15p_${suffix}`;
    const secretCipher = encrypt(`pa15-secret-${suffix}`);
    await harness.pool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,
      client_secret_encrypted,issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,
      validation_status,validated_at,provider_kind,claims_policy)
      VALUES($1,$2,'PA15 loopback OIDC','OIDC',TRUE,FALSE,$3,$4,$5,NULL,'estudiante',$6,$6,1,'VALID',$6,
        'GENERIC_OIDC','{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb)`,
      [providerId, tenantA, `pa15-client-${suffix}`, secretCipher, idpUrl, now]);
    const platform = `"${String(process.env.E2E_PLATFORM_SCHEMA).replace(/"/g, '""')}"`;
    if (!/^"test_e2e_[0-9]+_[a-f0-9]{8}_platform_control"$/.test(platform)) throw new Error('PA15 requiere esquema de plataforma efímero.');
    const pocAccess = { enabled: true, startsAt: new Date(now - 60_000).toISOString(),
      endsAt: new Date(now + 86_400_000).toISOString(), channels: [], allowInstitutionalHandoff: true };
    await harness.pool.query(`UPDATE ${platform}.tenant_auth_policies
      SET mode='LOCAL_AND_OIDC',provider_id=$2,version=1,poc_access=$3::jsonb,poc_access_version=1,updated_at=$4
      WHERE tenant_id=$1`, [tenantA, providerId, JSON.stringify(pocAccess), now]);
    await harness.pool.query(`UPDATE ${platform}.tenant_auth_policies
      SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=$1`,
      [tenantB, JSON.stringify(pocAccess), now]);
    adminToken = await harness.createSessionToken({ tenantId: tenantA, userId: admin.id, email: admin.email, role: 'admin' });
  });

  test.afterAll(async () => {
    if (idp) await idp.close();
    if (harness) await harness.stop();
    for (const [key, value] of Object.entries(originalEnv || {})) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (originalOrigins !== undefined) apiConfig.ALLOWED_ORIGINS = originalOrigins;
  });

  test('PA15-T02: la misma cuenta pasa del handoff a OIDC y sobrevive al apagado del piloto', async ({ browser }) => {
    test.setTimeout(180_000);
    const issuedPilotResponse = await fetch(`${harness.apiUrl}/api/v1/academic/users/${encodeURIComponent(seeded.student1.id)}/pilot-access-grants`, {
      method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, Origin: harness.webUrl }
    });
    expect(issuedPilotResponse.status).toBe(201);
    const issuedPilot = await issuedPilotResponse.json();
    expect(issuedPilot.grant.accessUrl).toContain(`tenant=${encodeURIComponent(tenantA)}`);

    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(issuedPilot.grant.accessUrl);
    await expect(page.getByLabel('Correo registrado')).toBeVisible();
    await page.getByLabel('Correo registrado').fill(targetEmail);
    await page.getByLabel('Código de acceso de un solo uso').fill(issuedPilot.token);
    const pilotRedeem = page.waitForResponse(response => response.url().includes('/api/v1/auth/pilot-grants/redeem') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Validar y entrar' }).click();
    expect((await pilotRedeem).status()).toBe(200);
    await expect.poll(() => page.evaluate(() => App.S().session.userId)).toBe(seeded.student1.id);
    const pilotCookies = await context.cookies(harness.webUrl);
    const pilotAccessToken = pilotCookies.find(cookie => cookie.name === 'at')?.value;
    expect(pilotAccessToken).toBeTruthy();

    const issuedLinkResponse = await fetch(`${harness.apiUrl}/api/v1/academic/users/${encodeURIComponent(seeded.student1.id)}/access-invitations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, Origin: harness.webUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ purpose: 'OIDC_LINK' })
    });
    expect(issuedLinkResponse.status).toBe(201);
    const issuedLink = await issuedLinkResponse.json();
    const ssoContext = await browser.newContext();
    const ssoPage = await ssoContext.newPage();
    await ssoPage.route(`${idpUrl}/authorize**`, async route => {
      const authorize = new URL(route.request().url());
      idp.setNonce(authorize.searchParams.get('nonce') || '');
      const callback = new URL(authorize.searchParams.get('redirect_uri'));
      callback.searchParams.set('code', 'pa15-loopback-code');
      callback.searchParams.set('state', authorize.searchParams.get('state') || '');
      await route.fulfill({ status: 302, headers: { location: callback.toString() } });
    });
    await ssoPage.goto(issuedLink.invitation.accessUrl);
    await expect(ssoPage.getByLabel('Código de un solo uso')).toBeVisible();
    await ssoPage.getByLabel('Código de un solo uso').fill(issuedLink.token);
    const linkStart = ssoPage.waitForResponse(response => response.url().includes('/api/v1/auth/oidc/link/start') && response.request().method() === 'POST');
    await ssoPage.getByRole('button', { name: 'Vincular con identidad institucional' }).click();
    expect((await linkStart).status()).toBe(200);
    await expect(ssoPage.locator('#app.role-estudiante')).toBeVisible({ timeout: 15_000 });
    await expect.poll(async () => {
      const response = await ssoContext.request.get(`${harness.apiUrl}/api/v1/auth/me`);
      if (response.status() !== 200) return null;
      return (await response.json()).userId;
    }, { timeout: 15_000 }).toBe(seeded.student1.id);

    const platform = `"${String(process.env.E2E_PLATFORM_SCHEMA).replace(/"/g, '""')}"`;
    const disabled = { enabled: false, startsAt: null, endsAt: null, channels: [], allowInstitutionalHandoff: false };
    await harness.pool.query(`UPDATE ${platform}.tenant_auth_policies
      SET poc_access=$2::jsonb,poc_access_version=poc_access_version+1,updated_at=$3 WHERE tenant_id=$1`,
      [tenantA, JSON.stringify(disabled), Date.now()]);
    const oldPilotMe = await context.request.get(`${harness.apiUrl}/api/v1/auth/me`, {
      headers: { Cookie: `at=${pilotAccessToken}; th=${tenantA}` }
    });
    expect(oldPilotMe.status()).toBe(401);
    const currentSsoMe = await ssoContext.request.get(`${harness.apiUrl}/api/v1/auth/me`);
    expect(currentSsoMe.status()).toBe(200);
    expect((await currentSsoMe.json()).userId).toBe(seeded.student1.id);

    const enrollmentBeforeAfter = await harness.pool.query(`SELECT id,tenant_id,student_id,subject_id,section_id,status,enrolled_at
      FROM enrollments WHERE tenant_id=$1 AND student_id=$2 ORDER BY id`, [tenantA, seeded.student1.id]);
    expect(enrollmentBeforeAfter.rows).toHaveLength(1);
    expect(enrollmentBeforeAfter.rows[0].section_id).toBe(seeded.section1Id);
    const identities = await harness.pool.query(`SELECT user_id,provider_type,provider_user_id FROM auth_identities
      WHERE tenant_id=$1 AND provider_type='OIDC' AND auth_provider_id=$2`, [tenantA, providerId]);
    expect(identities.rows).toEqual([{ user_id: seeded.student1.id, provider_type: 'OIDC', provider_user_id: `pa15-stable-sub-${providerId.slice(-8)}` }]);
    const tenantBIdentities = await harness.pool.query(`SELECT count(*)::int AS n FROM auth_identities
      WHERE tenant_id=$1 AND user_id=$2 AND provider_type='OIDC'`, [tenantB, targetB.id]);
    expect(tenantBIdentities.rows[0].n).toBe(0);
    const userCounts = await harness.pool.query(`SELECT tenant_id,count(*)::int AS n FROM users
      WHERE tenant_id=ANY($1::varchar[]) GROUP BY tenant_id ORDER BY tenant_id`, [[tenantA, tenantB]]);
    expect(userCounts.rows.map(row => row.n)).toEqual([5, 1]);
    expect(harness.getAiRequestCount()).toBe(0);
    await Promise.all([context.close(), ssoContext.close()]);
  });
});
