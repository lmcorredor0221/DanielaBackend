import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import pg from 'pg';
import nodemailer from 'nodemailer';
import { E2EHarness } from './fixtures/harness.js';
import { startAuthSmtpLoopback, TEST_CERT } from './fixtures/auth-smtp.js';
import { seedE2EData } from './fixtures/seed.js';
import { config as apiConfig } from '../apps/api/dist/config.js';
import { setAuthMailExecutorRole, startAuthAccessMailWorker } from '../apps/api/dist/jobs/auth-access-mail-worker.js';
import { AuthMailTransport } from '../apps/api/dist/application/auth/auth-mail-transport.js';
import { e2eWorkerDatabaseFixtureUrl } from './fixtures/database-safety.js';

function decodeQuotedPrintableEmail(value) {
  return String(value || '')
    .replace(/=(?:\r\n|\n)/g, '')
    .replace(/=([0-9a-f]{2})/gi, (_match, hex) => String.fromCharCode(Number.parseInt(hex, 16)));
}

function parseMagicLink(rawMessage) {
  const decoded = decodeQuotedPrintableEmail(rawMessage);
  const candidate = decoded.match(/https?:\/\/[^\s]+/)?.[0]?.replace(/[.,!?]+$/, '');
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    const query = new URLSearchParams(url.hash.slice(url.hash.indexOf('?') + 1));
    return {
      href: url.toString(), origin: url.origin, search: url.search, hash: url.hash,
      flowId: query.get('emailLinkFlowId'), token: query.get('emailLinkToken')
    };
  } catch { return null; }
}

test.describe('PA14-T02: enlace mágico sólo con confirmación explícita', () => {
  test.describe.configure({ mode: 'serial' });
  let harness, smtp, worker, dataA, dataB, tenants, sharedEmail;
  let rootClient, roleChanged = false, platformSchema, workerPassword;
  let savedEnv, savedAllowedOrigins;
  const deliveryKey = crypto.randomBytes(32).toString('hex');
  const deliveryKeyId = 'pa14e2e';

  async function enableWorkerRole() {
    const result = await rootClient.query(`SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,r.rolinherit,r.rolreplication,r.rolconnlimit,
      r.rolpassword IS NULL AS password_empty,
      ARRAY(SELECT granted.rolname::text FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid WHERE m.member=r.oid ORDER BY granted.rolname) AS memberships
      FROM pg_authid r WHERE r.rolname='auth_mail_executor_login'`);
    const role = result.rows[0];
    if (!role || role.rolcanlogin || !role.password_empty || role.rolsuper || role.rolbypassrls || role.rolcreatedb || role.rolcreaterole || role.rolinherit || role.rolreplication || role.rolconnlimit !== 0 ||
        JSON.stringify(role.memberships) !== JSON.stringify(['auth_mail_executor'])) {
      throw new Error('PA14 fixture refused to modify an unexpected auth mail worker role state.');
    }
    workerPassword = crypto.randomBytes(32).toString('hex');
    await rootClient.query(`ALTER ROLE auth_mail_executor_login LOGIN PASSWORD '${workerPassword}' CONNECTION LIMIT 1`);
    roleChanged = true;
    const workerUrl = new URL(process.env.TEST_DATABASE_URL);
    workerUrl.username = 'auth_mail_executor_login';
    workerUrl.password = workerPassword;
    process.env.AUTH_ACCESS_MAIL_DATABASE_URL = workerUrl.href;
  }

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    const keys = ['APP_KEK','AUTH_MODE','AI_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','AUTH_ACCESS_DISCOVERY_ENABLED',
      'AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','AUTH_ACCESS_DELIVERY_KEYRING_JSON',
      'AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID','AUTH_ACCESS_MAIL_WORKER_ENABLED','AUTH_ACCESS_MAIL_DATABASE_URL',
      'AUTH_MAIL_READY','AUTH_MAIL_ENABLED','AUTH_MAIL_HOST','AUTH_MAIL_PORT','AUTH_MAIL_USER','AUTH_MAIL_PASSWORD',
      'AUTH_MAIL_FROM','AUTH_MAIL_TLS_SERVERNAME','AUTH_MAIL_TLS_CA_PEM','AUTH_MAIL_CONNECTION_TIMEOUT_MS',
      'AUTH_MAIL_GREETING_TIMEOUT_MS','AUTH_MAIL_SOCKET_TIMEOUT_MS','PUBLIC_AUTH_ORIGIN'];
    savedEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    savedAllowedOrigins = apiConfig.ALLOWED_ORIGINS;
    platformSchema = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchema || !/^test_e2e_[0-9]+_[a-f0-9]{8}_platform_control$/.test(platformSchema)) {
      throw new Error('PA14 requiere el schema de plataforma desechable del harness.');
    }
    const suffix = crypto.randomBytes(4).toString('hex');
    tenants = { a: `pa14a_${suffix}`, b: `pa14b_${suffix}` };
    sharedEmail = `pa14-student-${suffix}@example.test`;
    process.env.NODE_ENV = 'test'; process.env.AI_MODE = 'simulated'; process.env.AUTH_MODE = 'local';
    process.env.ENABLE_DEMO_ENDPOINTS = 'false'; process.env.DEFAULT_TENANT_ID = tenants.a;
    process.env.APP_KEK = 'PA14 disposable fixture key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'true';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa14e2e: crypto.randomBytes(32).toString('hex') });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa14e2e';
    process.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON = JSON.stringify({ [deliveryKeyId]: deliveryKey });
    process.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID = deliveryKeyId;
    process.env.AUTH_ACCESS_MAIL_WORKER_ENABLED = 'true';
    process.env.AUTH_MAIL_READY = 'true'; process.env.AUTH_MAIL_ENABLED = 'true';
    process.env.AUTH_MAIL_HOST = '127.0.0.1'; process.env.AUTH_MAIL_PORT = '587';
    process.env.AUTH_MAIL_USER = `pa14-${suffix}`; process.env.AUTH_MAIL_PASSWORD = crypto.randomBytes(18).toString('hex');
    process.env.AUTH_MAIL_FROM = 'no-reply@example.test'; process.env.AUTH_MAIL_TLS_SERVERNAME = 'localhost';
    process.env.AUTH_MAIL_TLS_CA_PEM = TEST_CERT;
    process.env.AUTH_MAIL_CONNECTION_TIMEOUT_MS = '1000'; process.env.AUTH_MAIL_GREETING_TIMEOUT_MS = '1000'; process.env.AUTH_MAIL_SOCKET_TIMEOUT_MS = '1000';
    process.env.AUTH_ACCESS_MAIL_DATABASE_URL = e2eWorkerDatabaseFixtureUrl();

    smtp = await startAuthSmtpLoopback({ username: process.env.AUTH_MAIL_USER, password: process.env.AUTH_MAIL_PASSWORD });
    harness = new E2EHarness();
    await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN = harness.webUrl;
    apiConfig.ALLOWED_ORIGINS = [...new Set(`${apiConfig.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value => value.trim()).filter(Boolean))].join(',');
    const now = Date.now();
    await Promise.all([harness.ensureTenant(tenants.a), harness.ensureTenant(tenants.b)]);
    dataA = await seedE2EData(harness.pool, tenants.a, { prefix: `pa14_${suffix}_a` });
    dataB = await seedE2EData(harness.pool, tenants.b, { prefix: `pa14_${suffix}_b` });
    await harness.pool.query('UPDATE users SET email=$2 WHERE tenant_id=$1 AND id=$3', [tenants.a, sharedEmail, dataA.student1.id]);
    await harness.pool.query('UPDATE users SET email=$2 WHERE tenant_id=$1 AND id=$3', [tenants.b, sharedEmail, dataB.student1.id]);
    const pocA = { enabled:true, startsAt:new Date(now - 60_000).toISOString(), endsAt:new Date(now + 24*60*60_000).toISOString(), channels:['EMAIL_LINK','EMAIL_OTP'], allowInstitutionalHandoff:false };
    const pocB = { ...pocA, channels:['EMAIL_OTP'] };
    await harness.pool.query(`UPDATE "${platformSchema}".tenant_auth_policies
      SET poc_access=CASE tenant_id WHEN $1 THEN $3::jsonb WHEN $2 THEN $4::jsonb END,
          poc_access_version=1,updated_at=$5 WHERE tenant_id=ANY($6::varchar[])`,
    [tenants.a,tenants.b,JSON.stringify(pocA),JSON.stringify(pocB),now,[tenants.a,tenants.b]]);
    const baseUrl = process.env.E2E_BASE_DATABASE_URL || process.env.TEST_DATABASE_URL;
    rootClient = new pg.Client({ connectionString: baseUrl });
    await rootClient.connect();
    await enableWorkerRole();
    worker = await startAuthAccessMailWorker({
      pollIntervalMs: 30_000,
      transportFactory: mailConfig => new AuthMailTransport(mailConfig, options => nodemailer.createTransport({ ...options, port: smtp.port }))
    });
  });

  test.afterAll(async () => {
    try {
      await worker?.stop();
      await smtp?.close();
      if (roleChanged && rootClient) {
        await rootClient.query('ALTER ROLE auth_mail_executor_login NOLOGIN PASSWORD NULL CONNECTION LIMIT 0');
        const state = await rootClient.query(`SELECT r.rolcanlogin,r.rolpassword IS NULL AS password_empty,r.rolconnlimit,
          ARRAY(SELECT granted.rolname::text FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid WHERE m.member=r.oid ORDER BY granted.rolname) AS memberships
          FROM pg_authid r WHERE r.rolname='auth_mail_executor_login'`);
        expect(state.rows[0]).toMatchObject({ rolcanlogin:false, password_empty:true, rolconnlimit:0, memberships:['auth_mail_executor'] });
      }
    } finally {
      await rootClient?.end();
      await harness?.stop();
      apiConfig.ALLOWED_ORIGINS = savedAllowedOrigins;
      for (const [key, value] of Object.entries(savedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    }
  });

  test('PA14-T02: GET no consume; link confirma en el navegador iniciador y el tenant queda aislado', async ({ page }) => {
    test.setTimeout(180_000);
    page.setDefaultTimeout(15_000);
    page.setDefaultNavigationTimeout(15_000);
    await page.goto(`${harness.webUrl}/#/login?tenant=${encodeURIComponent(tenants.a)}`);
    await page.getByLabel('Correo electrónico').fill(sharedEmail);
    const requestPromise = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/request') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Enviar enlace seguro' }).click();
    const request = await requestPromise;
    expect(request.status()).toBe(202);
    const body = await request.json();
    const queued = await worker.processBatch();
    expect(queued).toBeGreaterThanOrEqual(1);
    const link = parseMagicLink(smtp.received.at(-1));
    expect(Boolean(link), 'el enlace se captura desde MIME del SMTP TLS loopback').toBe(true);
    if (!link) throw new Error('PA14 email fixture did not contain a parseable link.');
    expect(link.origin === harness.webUrl).toBe(true);
    expect(link.search === '').toBe(true);
    expect(/^#\/login\?/.test(link.hash)).toBe(true);
    const flowId = link.flowId;
    const token = link.token;
    expect(flowId === body.flowId).toBe(true);
    expect(/^[A-Za-z0-9_-]{43}$/.test(token || '')).toBe(true);

    const verifyRequests = [];
    const captureVerify = req => { if (req.url().includes('/api/v1/auth/email/verify-link')) verifyRequests.push(req); };
    page.on('request', captureVerify);
    try { await page.goto(link.href); }
    catch { throw new Error('PA14 link navigation failed before rendering the login page.'); }
    await expect(page.getByRole('heading', { name: 'Confirma el acceso a Daniela' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => location.hash === '#/login')).toBe(true);
    expect(verifyRequests).toHaveLength(0, 'abrir la página y cualquier prefetch no verifica ni consume el enlace');
    const schema = process.env.E2E_TEST_SCHEMA;
    expect(schema).toMatch(/^test_e2e_[0-9]+_[a-f0-9]{8}$/);
    const authSchema = `"${schema}_auth_access"`;
    const pending = await harness.pool.query(`SELECT state,channel FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flowId]);
    expect(pending.rows[0]).toEqual({ state:'PENDING', channel:'EMAIL_LINK' });

    const otherContext = await page.context().browser().newContext();
    const otherPage = await otherContext.newPage();
    try {
      try { await otherPage.goto(link.href); }
      catch { throw new Error('PA14 second-browser navigation failed before rendering the login page.'); }
      await expect(otherPage.getByRole('heading', { name: 'Confirma el acceso a Daniela' })).toBeVisible();
      const stillPendingBeforeConfirm = await harness.pool.query(`SELECT state FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flowId]);
      expect(stillPendingBeforeConfirm.rows[0].state).toBe('PENDING', 'abrir el enlace en otro navegador no lo consume');
      const rejectedInOtherBrowser = otherPage.waitForResponse(response => response.url().includes('/api/v1/auth/email/verify-link') && response.request().method() === 'POST');
      await otherPage.getByRole('button', { name: 'Continuar con el enlace' }).click();
      expect((await rejectedInOtherBrowser).status()).toBe(401);
      await expect(otherPage.getByRole('heading', { name: 'Ingresa con tu correo' })).toBeVisible();
      await expect(otherPage.getByRole('alert')).toContainText('El enlace no se pudo verificar en este navegador');
      await expect(otherPage.getByRole('button', { name: 'Continuar con código' })).toBeVisible();
      const stillPendingAfterReject = await harness.pool.query(`SELECT state FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flowId]);
      expect(stillPendingAfterReject.rows[0].state).toBe('PENDING', 'el servidor rechaza el navegador distinto sin consumir el enlace');
    } finally {
      await otherContext.close();
    }

    const verifyResponse = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/verify-link') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar con el enlace' }).click();
    const verified = await verifyResponse;
    expect(verified.status()).toBe(200);
    expect(verified.request().url().includes(token)).toBe(false);
    expect((verified.request().headers().referer || '').includes(token)).toBe(false);
    await expect(page.getByRole('heading', { name: 'Institución disponible' })).toBeVisible();
    const stored = await page.evaluate(() => `${Object.values(localStorage).join('\n')}\n${Object.values(sessionStorage).join('\n')}`);
    expect(stored.includes(token)).toBe(false);
    const memberships = await page.locator('.login-membership').allTextContents();
    expect(memberships.join(' ')).toContain(tenants.a);
    expect(memberships.join(' ')).not.toContain(tenants.b);
    const consumed = await harness.pool.query(`SELECT state,normalized_email FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flowId]);
    expect(consumed.rows[0]).toEqual({ state:'VERIFIED', normalized_email:sharedEmail });
    page.off('request', captureVerify);

    const select = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/select') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    expect((await select).status()).toBe(200);
    await expect(page.getByRole('heading', { name: /¿Cuáles son tus 3 funciones principales como Estudiante\?/ })).toBeVisible();
    await page.getByRole('button', { name: 'Explorar por mi cuenta' }).click();
    await expect(page.locator('#overlay')).toBeHidden();
    const session = await harness.pool.query(`SELECT tenant_id,user_id,auth_method,proof_channel FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='POC_ACCESS'`, [tenants.a,dataA.student1.id]);
    expect(session.rows).toHaveLength(1);
    expect(session.rows[0]).toMatchObject({ tenant_id:tenants.a, user_id:dataA.student1.id, auth_method:'POC_ACCESS', proof_channel:'EMAIL_LINK' });
    const audit = await harness.pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND action='AUTH_EMAIL_LINK_LOGIN'`, [tenants.a,dataA.student1.id]);
    expect(audit.rows[0].n).toBe(1);
    const finalFlow = await harness.pool.query(`SELECT state,normalized_email,proof_ticket_hash FROM ${authSchema}.email_flows WHERE flow_id=$1`, [flowId]);
    expect(finalFlow.rows[0]).toMatchObject({ state:'CONSUMED', normalized_email:null, proof_ticket_hash:null });

    const now = Date.now();
    const pocBWithLink = { enabled:true, startsAt:new Date(now - 60_000).toISOString(), endsAt:new Date(now + 24*60*60_000).toISOString(), channels:['EMAIL_OTP','EMAIL_LINK'], allowInstitutionalHandoff:false };
    const enabledB = await harness.pool.query(`UPDATE "${platformSchema}".tenant_auth_policies
      SET poc_access=$2::jsonb,poc_access_version=2,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
    [tenants.b,JSON.stringify(pocBWithLink),now]);
    expect(enabledB.rowCount).toBe(1);

    await expect.poll(() => page.evaluate(() => Boolean(window.App?.S?.()?.session?.auth))).toBe(true);
    const switchRequest = await page.evaluate(async ({ email, tenantHint }) => {
      const contextResponse = await fetch('/api/v1/auth/email/context', { credentials: 'same-origin', cache: 'no-store' });
      if (!contextResponse.ok) return { status: contextResponse.status, flowId: '' };
      const context = await contextResponse.json();
      const response = await fetch('/api/v1/auth/email/request', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store',
        headers: { 'content-type': 'application/json', 'x-csrf-token': String(context.csrfToken || '') },
        body: JSON.stringify({ email, channel: 'EMAIL_LINK', tenantHint })
      });
      const body = await response.json().catch(() => ({}));
      return { status: response.status, flowId: String(body?.flowId || '') };
    }, { email: sharedEmail, tenantHint: tenants.b });
    expect(switchRequest.status).toBe(202);
    expect(switchRequest.flowId.length > 0).toBe(true);
    expect(await worker.processBatch()).toBeGreaterThanOrEqual(1);
    const switchLink = parseMagicLink(smtp.received.at(-1));
    expect(Boolean(switchLink)).toBe(true);
    if (!switchLink) throw new Error('PA14 account-switch email fixture did not contain a parseable link.');
    expect(switchLink.origin === harness.webUrl).toBe(true);
    expect(switchLink.search === '').toBe(true);
    expect(switchLink.flowId === switchRequest.flowId).toBe(true);
    const secondFlowId = switchLink.flowId;

    const pendingSelects = [];
    const captureSelect = req => { if (req.url().includes('/api/v1/auth/email/select')) pendingSelects.push(req); };
    page.on('request', captureSelect);
    try { await page.goto(switchLink.href); }
    catch { throw new Error('PA14 account-switch link navigation failed before rendering the login page.'); }
    await expect(page.getByRole('heading', { name: 'Confirma el acceso a Daniela' })).toBeVisible();
    await expect.poll(() => page.evaluate(() => location.hash === '#/login')).toBe(true);
    const switchVerify = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/verify-link') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar con el enlace' }).click();
    expect((await switchVerify).status()).toBe(200);
    await page.locator(`input[name="emailTenant"][value="${tenants.b}"]`).check();
    await expect(page.locator('input[name="emailTenant"]:checked')).toHaveValue(tenants.b);
    const switchWarning = page.getByRole('alert').filter({ hasText:'Vas a cambiar de cuenta o institución.' });
    await expect(switchWarning).toBeVisible();
    await expect(page.getByRole('button', { name:'Continuar y cambiar de cuenta' })).toBeVisible();
    expect(pendingSelects).toHaveLength(0, 'la sesión A permanece activa antes de la decisión explícita');
    const switchMemberships = await page.locator('.login-membership').allTextContents();
    expect(switchMemberships.join(' ')).toContain(tenants.a);
    expect(switchMemberships.join(' ')).toContain(tenants.b);
    const changeResponse = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/select') && response.request().method() === 'POST');
    await page.getByRole('button', { name:'Continuar y cambiar de cuenta' }).click();
    expect((await changeResponse).status()).toBe(200);
    page.off('request', captureSelect);
    const sessionsAfterSwitch = await harness.pool.query(`SELECT tenant_id,user_id,auth_method,proof_channel,revoked FROM auth_sessions
      WHERE (tenant_id=$1 AND user_id=$2) OR (tenant_id=$3 AND user_id=$4) ORDER BY tenant_id`,
    [tenants.a,dataA.student1.id,tenants.b,dataB.student1.id]);
    expect(sessionsAfterSwitch.rows).toHaveLength(2);
    expect(sessionsAfterSwitch.rows.find(row => row.tenant_id===tenants.a)).toMatchObject({ auth_method:'POC_ACCESS',proof_channel:'EMAIL_LINK',revoked:true });
    expect(sessionsAfterSwitch.rows.find(row => row.tenant_id===tenants.b)).toMatchObject({ auth_method:'POC_ACCESS',proof_channel:'EMAIL_LINK',revoked:false });
    const consumedSwitchFlow = await harness.pool.query(`SELECT state,normalized_email,proof_ticket_hash FROM ${authSchema}.email_flows WHERE flow_id=$1`, [secondFlowId]);
    expect(consumedSwitchFlow.rows[0]).toMatchObject({ state:'CONSUMED',normalized_email:null,proof_ticket_hash:null });
    expect(pendingSelects).toHaveLength(1);
    expect(pendingSelects[0].postDataJSON()?.flowId===secondFlowId).toBe(true);
    expect((await harness.pool.query(`SELECT count(*)::int AS n FROM audit_events WHERE tenant_id=$1 AND actor_id=$2 AND action='AUTH_EMAIL_LINK_LOGIN'`, [tenants.b,dataB.student1.id])).rows[0].n).toBe(1);
  });
});
