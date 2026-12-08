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

test.describe('PA13-T01: acceso por correo antes de elegir tenant', () => {
  test.describe.configure({ mode: 'serial' });
  let harness, smtp, worker, dataA, dataB, tenants, sharedEmail;
  let rootClient, roleChanged = false;
  let platformSchema, workerPassword;
  let savedEnv, savedAllowedOrigins;
  const deliveryKey = crypto.randomBytes(32).toString('hex');
  const deliveryKeyId = 'pa13e2e';

  async function enableWorkerRole() {
    const roleState = await rootClient.query(`SELECT r.rolcanlogin,r.rolsuper,r.rolbypassrls,r.rolcreatedb,r.rolcreaterole,r.rolinherit,r.rolreplication,r.rolconnlimit,
      r.rolpassword IS NULL AS password_empty,
      ARRAY(SELECT granted.rolname::text FROM pg_auth_members m JOIN pg_roles granted ON granted.oid=m.roleid WHERE m.member=r.oid ORDER BY granted.rolname) AS memberships
      FROM pg_authid r WHERE r.rolname='auth_mail_executor_login'`);
    const role = roleState.rows[0];
    if (!role || role.rolcanlogin || !role.password_empty || role.rolsuper || role.rolbypassrls || role.rolcreatedb || role.rolcreaterole || role.rolinherit || role.rolreplication || role.rolconnlimit !== 0 ||
        JSON.stringify(role.memberships) !== JSON.stringify(['auth_mail_executor'])) {
      throw new Error('PA13 fixture refused to modify an unexpected auth mail worker role state.');
    }
    workerPassword = crypto.randomBytes(32).toString('hex');
    await rootClient.query(`ALTER ROLE auth_mail_executor_login LOGIN PASSWORD '${workerPassword}' CONNECTION LIMIT 1`);
    roleChanged = true;
    const workerUrl = new URL(process.env.TEST_DATABASE_URL);
    workerUrl.username = 'auth_mail_executor_login';
    workerUrl.password = workerPassword;
    process.env.AUTH_ACCESS_MAIL_DATABASE_URL = workerUrl.href;
  }

  async function requestCode(page, tenant) {
    await page.goto(`${harness.webUrl}/#/login?tenant=${encodeURIComponent(tenant)}`);
    await page.getByLabel('Correo electrónico').fill(sharedEmail);
    await page.evaluate(() => window.App.refresh());
    await expect(page.getByLabel('Correo electrónico')).toHaveValue(sharedEmail);
    const requested = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/request') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar con código' }).click();
    const response = await requested;
    expect(response.status()).toBe(202);
    const body = await response.json();
    const sent = await worker.processBatch();
    const disposableSchema = process.env.E2E_TEST_SCHEMA;
    if (!disposableSchema || !/^test_e2e_[0-9]+_[a-f0-9]{8}$/.test(disposableSchema)) {
      throw new Error('PA13 diagnostic refused a schema outside the disposable E2E allowlist.');
    }
    const authSchema = `"${disposableSchema}_auth_access"`;
    const queueState = await rootClient.query(`
      SELECT count(f.flow_id)::integer AS flow_count, max(f.state) AS flow_state,
        count(d.delivery_id)::integer AS delivery_count, max(d.status) AS delivery_status,
        bool_or(f.state='PENDING') AS flow_pending, bool_or(f.expires_at>$2) AS flow_live,
        bool_or(d.status='PENDING') AS delivery_pending, bool_or(d.next_attempt_at<=$2) AS delivery_due,
        bool_or(d.expires_at>$2) AS delivery_live, bool_or(d.payload_ciphertext IS NOT NULL) AS payload_present
      FROM ${authSchema}.email_flows f
      LEFT JOIN ${authSchema}.email_deliveries d ON d.flow_id=f.flow_id
      WHERE f.flow_id=$1`, [body.flowId, Date.now()]);
    const queue = queueState.rows[0] || {};
    console.log('[PA13-T01 queue diagnostic]', JSON.stringify({
      flowCount: Number(queue.flow_count) || 0,
      flowState: typeof queue.flow_state === 'string' ? queue.flow_state : null,
      deliveryCount: Number(queue.delivery_count) || 0,
      deliveryStatus: typeof queue.delivery_status === 'string' ? queue.delivery_status : null,
      claimPredicates: {
        flowPending: queue.flow_pending === true,
        flowLive: queue.flow_live === true,
        deliveryPending: queue.delivery_pending === true,
        deliveryDue: queue.delivery_due === true,
        deliveryLive: queue.delivery_live === true,
        payloadPresent: queue.payload_present === true
      },
      sendEnabled: process.env.AUTH_MAIL_ENABLED === 'true',
      claimed: sent
    }));
    if (sent === 0) {
      // Release the worker's single allowed DB connection before probing the same
      // identity; this probe is read-only and runs only against the disposable DB.
      await worker.stop();
      worker = null;
      const probe = new pg.Client({ connectionString: process.env.AUTH_ACCESS_MAIL_DATABASE_URL });
      let workerSchema;
      let identity;
      try {
        await probe.connect();
        workerSchema = await setAuthMailExecutorRole(probe);
        const resolved = await probe.query(`SELECT session_user,current_user AS effective_user,
          current_schema() AS current_schema,current_schemas(false)::text[] AS schema_path`);
        identity = resolved.rows[0] || {};
      } finally {
        await probe.end().catch(() => {});
      }
      if (!/^[a-z_][a-z0-9_]{0,62}$/.test(workerSchema || '') || `${workerSchema}_auth_access`.length > 63) {
        throw new Error('PA13 diagnostic refused an invalid worker schema.');
      }
      const workerAuthSchema = `${workerSchema}_auth_access`;
      const functionInfo = await rootClient.query(`
        SELECT owner.rolname AS owner, p.prosecdef AS security_definer,
          has_function_privilege('auth_mail_executor',p.oid,'EXECUTE') AS execute_granted
        FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
        JOIN pg_roles owner ON owner.oid=p.proowner
        WHERE n.nspname=$1 AND p.proname='claim_auth_email_delivery' AND p.pronargs=4`, [workerAuthSchema]);
      const tableInfo = await rootClient.query(`
        SELECT owner.rolname AS owner, c.relrowsecurity AS row_security,
          c.relforcerowsecurity AS force_row_security
        FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        JOIN pg_roles owner ON owner.oid=c.relowner
        WHERE n.nspname=$1 AND c.relname='email_deliveries'`, [workerAuthSchema]);
      console.log('[PA13-T01 worker capability diagnostic]', JSON.stringify({
        expectedAppSchema: disposableSchema,
        returnedAppSchema: workerSchema,
        schemaMatches: workerSchema === disposableSchema,
        sessionUser: identity.session_user,
        effectiveUser: identity.effective_user,
        currentSchema: identity.current_schema,
        schemaPath: Array.isArray(identity.schema_path) ? identity.schema_path : null,
        claimFunction: functionInfo.rows[0] || null,
        deliveriesTable: tableInfo.rows[0] || null
      }));
    }
    expect(sent).toBeGreaterThanOrEqual(1);
    const mail = smtp.received.at(-1) || '';
    // Read the labelled body value; a numeric Message-ID or address is not an OTP.
    const otp = mail.replace(/=\r?\n/g, '').match(/acceso a Daniela es (\d{8})\./)?.[1];
    expect(otp, 'el OTP se captura únicamente desde el SMTP TLS de loopback').toBeTruthy();
    await expect(page.getByLabel('Código de acceso')).toBeVisible();
    return { flowId: body.flowId, otp };
  }

  async function verifyCode(page, otp) {
    await page.getByLabel('Código de acceso').fill(otp);
    const responsePromise = page.waitForResponse(response => response.url().includes('/api/v1/auth/email/verify') && response.request().method() === 'POST');
    await page.getByRole('button', { name: 'Verificar correo' }).click();
    const response = await responsePromise;
    expect(response.status(),await response.text()).toBe(200);
  }

  test.beforeAll(async () => {
    test.setTimeout(180_000);
    const keys = ['APP_KEK','AUTH_MODE','ENABLE_DEMO_ENDPOINTS','DEFAULT_TENANT_ID','AUTH_ACCESS_DISCOVERY_ENABLED',
      'AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID','AUTH_ACCESS_DELIVERY_KEYRING_JSON',
      'AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID','AUTH_ACCESS_MAIL_WORKER_ENABLED','AUTH_ACCESS_MAIL_DATABASE_URL',
      'AUTH_MAIL_READY','AUTH_MAIL_ENABLED','AUTH_MAIL_HOST','AUTH_MAIL_PORT','AUTH_MAIL_USER','AUTH_MAIL_PASSWORD',
      'AUTH_MAIL_FROM','AUTH_MAIL_TLS_SERVERNAME','AUTH_MAIL_TLS_CA_PEM','AUTH_MAIL_CONNECTION_TIMEOUT_MS',
      'AUTH_MAIL_GREETING_TIMEOUT_MS','AUTH_MAIL_SOCKET_TIMEOUT_MS','PUBLIC_AUTH_ORIGIN'];
    savedEnv = Object.fromEntries(keys.map(key => [key, process.env[key]]));
    savedAllowedOrigins = apiConfig.ALLOWED_ORIGINS;
    platformSchema = process.env.E2E_PLATFORM_SCHEMA;
    if (!platformSchema || !/^test_e2e_[0-9]+_[a-f0-9]{8}_platform_control$/.test(platformSchema)) throw new Error('PA13 requiere el schema de plataforma desechable del harness.');
    const suffix = crypto.randomBytes(4).toString('hex');
    tenants = { a: `pa13a_${suffix}`, b: `pa13b_${suffix}` };
    sharedEmail = `pa13-student-${suffix}@example.test`;
    process.env.NODE_ENV = 'test'; process.env.AI_MODE = 'simulated'; process.env.AUTH_MODE = 'local';
    process.env.ENABLE_DEMO_ENDPOINTS = 'false'; process.env.DEFAULT_TENANT_ID = tenants.a;
    process.env.APP_KEK = 'PA13 disposable fixture key only';
    process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'true';
    process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa13e2e: crypto.randomBytes(32).toString('hex') });
    process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa13e2e';
    process.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON = JSON.stringify({ [deliveryKeyId]: deliveryKey });
    process.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID = deliveryKeyId;
    process.env.AUTH_ACCESS_MAIL_WORKER_ENABLED = 'true';
    process.env.AUTH_MAIL_READY = 'true'; process.env.AUTH_MAIL_ENABLED = 'true';
    process.env.AUTH_MAIL_HOST = '127.0.0.1'; process.env.AUTH_MAIL_PORT = '587';
    process.env.AUTH_MAIL_USER = `pa13-${suffix}`; process.env.AUTH_MAIL_PASSWORD = crypto.randomBytes(18).toString('hex');
    process.env.AUTH_MAIL_FROM = 'no-reply@example.test'; process.env.AUTH_MAIL_TLS_SERVERNAME = 'localhost';
    process.env.AUTH_MAIL_TLS_CA_PEM = TEST_CERT;
    process.env.AUTH_MAIL_CONNECTION_TIMEOUT_MS = '1000'; process.env.AUTH_MAIL_GREETING_TIMEOUT_MS = '1000'; process.env.AUTH_MAIL_SOCKET_TIMEOUT_MS = '1000';
    process.env.AUTH_ACCESS_MAIL_DATABASE_URL = e2eWorkerDatabaseFixtureUrl();

    smtp = await startAuthSmtpLoopback({ username: process.env.AUTH_MAIL_USER, password: process.env.AUTH_MAIL_PASSWORD });
    harness = new E2EHarness(); await harness.start();
    process.env.PUBLIC_AUTH_ORIGIN = harness.webUrl;
    apiConfig.ALLOWED_ORIGINS = [...new Set(`${apiConfig.ALLOWED_ORIGINS},${harness.webUrl}`.split(',').map(value => value.trim()).filter(Boolean))].join(',');
    const now = Date.now();
    await Promise.all([harness.ensureTenant(tenants.a), harness.ensureTenant(tenants.b)]);
    dataA = await seedE2EData(harness.pool, tenants.a, { prefix: `pa13_${suffix}_a` });
    dataB = await seedE2EData(harness.pool, tenants.b, { prefix: `pa13_${suffix}_b` });
    await harness.pool.query('UPDATE users SET email=$2 WHERE tenant_id=$1 AND id=$3', [tenants.a, sharedEmail, dataA.student1.id]);
    await harness.pool.query('UPDATE users SET email=$2 WHERE tenant_id=$1 AND id=$3', [tenants.b, sharedEmail, dataB.student1.id]);
    const poc = { enabled: true, startsAt: new Date(now - 60_000).toISOString(), endsAt: new Date(now + 24 * 60 * 60_000).toISOString(), channels: ['EMAIL_OTP'], allowInstitutionalHandoff: false };
    await harness.pool.query(`UPDATE "${platformSchema}".tenant_auth_policies SET poc_access=$2::jsonb,poc_access_version=1,updated_at=$3 WHERE tenant_id=ANY($1::varchar[])`, [[tenants.a,tenants.b],JSON.stringify(poc),now]);
    const baseUrl = process.env.E2E_BASE_DATABASE_URL || process.env.TEST_DATABASE_URL;
    rootClient = new pg.Client({ connectionString: baseUrl }); await rootClient.connect();
    await enableWorkerRole();
    worker = await startAuthAccessMailWorker({ pollIntervalMs: 30_000, transportFactory: mailConfig => new AuthMailTransport(mailConfig, options => nodemailer.createTransport({ ...options, port: smtp.port })) });
  });

  test.afterAll(async () => {
    await worker?.stop().catch(() => {});
    await smtp?.close().catch(() => {});
    if (roleChanged && rootClient) await rootClient.query('ALTER ROLE auth_mail_executor_login NOLOGIN PASSWORD NULL CONNECTION LIMIT 0').catch(error => console.error('[PA13 role restore]', error.message));
    await rootClient?.end().catch(() => {});
    if (harness) await harness.stop();
    apiConfig.ALLOWED_ORIGINS = savedAllowedOrigins;
    for (const [key, value] of Object.entries(savedEnv || {})) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  });

  test('PA13-T01: OTP loopback descubre dos tenants, valida tenant activo y mantiene recursos de A tras recarga', async ({ page }) => {
    test.setTimeout(180_000);
    const first = await requestCode(page, tenants.a);
    await verifyCode(page, first.otp);
    await expect(page.getByRole('heading', { name: 'Elige una institución' })).toBeVisible();
    await expect(page.getByText('PA13', { exact: false }).first()).toBeVisible();
    const response = page.waitForResponse(value => value.url().includes('/api/v1/auth/email/select') && value.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar', exact: true }).click();
    expect((await response).status()).toBe(200);
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.a}` })).toHaveCount(1);
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.b}` })).toHaveCount(0);
    await page.reload();
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.a}` })).toHaveCount(1);

    await page.goto(`${harness.webUrl}/#/login?tenant=${encodeURIComponent(tenants.b)}`);
    const second = await requestCode(page, tenants.b);
    const selectRequestsBeforeConfirmation = [];
    const capturePrematureSelect = request => {
      if (request.url().includes('/api/v1/auth/email/select')) selectRequestsBeforeConfirmation.push(request);
    };
    page.on('request', capturePrematureSelect);
    await verifyCode(page, second.otp);
    await expect(page.getByRole('alert').filter({ hasText: 'Vas a cambiar de cuenta o institución.' })).toBeVisible();
    const switchNotice = page.getByRole('alert').filter({ hasText: 'Vas a cambiar de cuenta o institución.' });
    await expect(switchNotice).toContainText(sharedEmail);
    await expect(switchNotice).toContainText(tenants.a);
    await expect(page.getByRole('button', { name: 'Continuar y cambiar de cuenta' })).toBeVisible();
    expect(selectRequestsBeforeConfirmation).toHaveLength(0);
    page.off('request', capturePrematureSelect);
    const switched = page.waitForResponse(value => value.url().includes('/api/v1/auth/email/select') && value.request().method() === 'POST');
    await page.getByRole('button', { name: 'Continuar y cambiar de cuenta' }).click();
    expect((await switched).status()).toBe(200);
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.b}` })).toHaveCount(1);
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.a}` })).toHaveCount(0);
    await page.reload();
    await expect(page.locator('#app.role-estudiante')).toBeVisible();
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.b}` })).toHaveCount(1);
    await expect(page.getByRole('article').filter({ hasText: `Matemáticas ${tenants.a}` })).toHaveCount(0);
  });
});
