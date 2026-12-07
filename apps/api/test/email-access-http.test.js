import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';

const quote = value => `"${value.replace(/"/g, '""')}"`;
const cookieMap = headers => new Map((headers['set-cookie'] || []).map(line => {
  const pair = line.split(';', 1)[0];
  const splitAt = pair.indexOf('=');
  return [pair.slice(0, splitAt), pair.slice(splitAt + 1)];
}));
const cookieHeader = cookies => [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');

async function createTenant(pool, platformSchemaName, input) {
  const now = Date.now();
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$2,$3,$4,$5,$6,$6)`, [input.id, input.slug, input.name, `${input.slug}.invalid`, input.status || 'ACTIVE', now]);
  const pocAccess = {
    enabled: input.enabled,
    startsAt: input.startsAt || new Date(now - 60_000).toISOString(),
    endsAt: input.endsAt || new Date(now + 24 * 60 * 60_000).toISOString(),
    channels: input.channels || (input.enabled ? ['EMAIL_OTP'] : []),
    allowInstitutionalHandoff: false
  };
  await pool.query(`UPDATE ${quote(platformSchemaName)}.tenant_auth_policies
    SET poc_access=$2::jsonb,poc_access_version=2,version=version+1,updated_at=$3 WHERE tenant_id=$1`,
  [input.id, JSON.stringify(pocAccess), now]);
}

test('PA11-T01: solicitud OTP uniforme, gate de tenant vigente y sin envío real ni roster lookup', async () => {
  const keys = [
    'DATABASE_URL','TEST_DATABASE_URL','DEFAULT_TENANT_ID','NODE_ENV','AUTH_MODE','APP_KEK',
    'AUTH_ACCESS_DISCOVERY_ENABLED','AUTH_ACCESS_HMAC_KEYS_JSON','AUTH_ACCESS_HMAC_ACTIVE_KEY_ID',
    'AUTH_ACCESS_DELIVERY_KEYRING_JSON','AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID','AUTH_MAIL_READY',
    'PUBLIC_AUTH_ORIGIN','ALLOWED_ORIGINS'
  ];
  const original = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  let poolModule;
  try {
    await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
      const scopedUrl = new URL(testUrl);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      process.env.DATABASE_URL = scopedUrl.href;
      process.env.TEST_DATABASE_URL = scopedUrl.href;
      process.env.NODE_ENV = 'test';
      process.env.AUTH_MODE = 'local';
      process.env.APP_KEK = 'PA11 disposable fixture encryption key for isolated tests 2026';
      process.env.AUTH_ACCESS_DISCOVERY_ENABLED = 'true';
      process.env.AUTH_ACCESS_HMAC_KEYS_JSON = JSON.stringify({ pa11test: crypto.randomBytes(32).toString('hex') });
      process.env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID = 'pa11test';
      process.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON = JSON.stringify({ pa11delivery: crypto.randomBytes(32).toString('hex') });
      process.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID = 'pa11delivery';
      process.env.AUTH_MAIL_READY = 'true'; // capability flag only; no SMTP config and no worker is started.
      const origin = 'http://127.0.0.1:3000';
      process.env.PUBLIC_AUTH_ORIGIN = origin;
      process.env.ALLOWED_ORIGINS = origin;
      process.env.DEFAULT_TENANT_ID = '';

      const [{ app }, { config: apiConfig }, dbModule] = await Promise.all([
        import('../dist/server.js'), import('../dist/config.js'), import('../dist/db/pool.js')
      ]);
      poolModule = dbModule;
      apiConfig.NODE_ENV = 'test';
      apiConfig.AUTH_MODE = 'local';
      const request = (await import('supertest')).default;
      const suffix = crypto.randomBytes(6).toString('hex');
      const tenantA = `pa11a_${suffix}`;
      const tenantOff = `pa11off_${suffix}`;
      const tenantExpired = `pa11exp_${suffix}`;
      const tenantSuspended = `pa11susp_${suffix}`;
      const now = Date.now();
      await createTenant(ownerPool, platformSchemaName, { id: tenantA, slug: `${tenantA}-slug`, name: 'PA11 active', enabled: true });
      await createTenant(ownerPool, platformSchemaName, { id: tenantOff, slug: `${tenantOff}-slug`, name: 'PA11 disabled', enabled: false, startsAt: null, endsAt: null });
      await createTenant(ownerPool, platformSchemaName, { id: tenantExpired, slug: `${tenantExpired}-slug`, name: 'PA11 expired', enabled: true,
        startsAt: new Date(now - 24 * 60 * 60_000).toISOString(), endsAt: new Date(now - 60_000).toISOString() });
      await createTenant(ownerPool, platformSchemaName, { id: tenantSuspended, slug: `${tenantSuspended}-slug`, name: 'PA11 suspended', enabled: true, status: 'ACTIVE' });
      const emails = {
        student: `student-${suffix}@example.test`, inactive: `inactive-${suffix}@example.test`,
        admin: `admin-${suffix}@example.test`, unknown: `unknown-${suffix}@example.test`
      };
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,'Student','estudiante','local','ACTIVE',$4),($5,$2,$6,'Inactive','docente','local','INACTIVE',$4),
              ($7,$2,$8,'Admin','admin','local','ACTIVE',$4)`,
      [`pa11student_${suffix}`, tenantA, emails.student, now, `pa11inactive_${suffix}`, emails.inactive, `pa11admin_${suffix}`, emails.admin]);

      async function context(tenantId) {
        const response = await request(app).get(`/api/v1/auth/access-context?tenant=${tenantId}`).set('Origin', origin);
        return { response, cookies: cookieMap(response.headers), csrf: response.body.csrfToken };
      }
      async function requestOtp(ctx, email, tenantHint) {
        return request(app).post('/api/v1/auth/email/request')
          .set({ Origin: origin, Cookie: cookieHeader(ctx.cookies), 'x-csrf-token': ctx.csrf })
          .send({ email, channel: 'EMAIL_OTP', ...(tenantHint ? { tenantHint } : {}) });
      }

      const activeContext = await context(tenantA);
      assert.equal(activeContext.response.status, 200, JSON.stringify(activeContext.response.body));
      assert.ok(activeContext.response.body.methods.includes('EMAIL_OTP'));
      assert.ok(activeContext.cookies.has('poc-tenant'), 'el tenant viene del cookie HttpOnly del contexto');
      const results = [];
      for (const email of [emails.student, emails.inactive, emails.admin, emails.unknown]) {
        const response = await requestOtp(activeContext, email, tenantOff);
        results.push(response);
        assert.equal(response.status, 202, JSON.stringify(response.body));
        assert.deepEqual(Object.keys(response.body).sort(), ['accepted', 'flowId']);
        assert.equal(response.body.accepted, true);
        assert.match(response.body.flowId, /^[A-Za-z0-9_-]{8,128}$/);
        assert.equal(JSON.stringify(response.body).includes(email), false);
        for (const cookie of response.headers['set-cookie'] || []) {
          const pair = cookie.split(';', 1)[0];
          const index = pair.indexOf('=');
          activeContext.cookies.set(pair.slice(0, index), pair.slice(index + 1));
        }
      }
      assert.deepEqual(results.map(item => [item.status, Object.keys(item.body).sort()]),
        Array.from({ length: 4 }, () => [202, ['accepted', 'flowId']]),
        'existente, inactivo, admin e inexistente reciben mismo status/campos; tenantHint no concede permiso');

      const authSchema = quote(`${schemaName}_auth_access`);
      const flow = await ownerPool.query(`SELECT flow_id,normalized_email,tenant_hint,state FROM ${authSchema}.email_flows ORDER BY created_at`);
      assert.equal(flow.rowCount, 4);
      assert.ok(flow.rows.every(row => row.tenant_hint === tenantA), 'el tenant almacenado se toma del contexto HttpOnly, no del body');
      const deliveries = await ownerPool.query(`SELECT flow_id,delivery_id,channel,payload_ciphertext,payload_key_id,expires_at,status FROM ${authSchema}.email_deliveries`);
      assert.equal(deliveries.rowCount, 4);
      assert.ok(deliveries.rows.every(row => row.status === 'PENDING'), 'el worker aislado no se ejecutó; nada se envió');
      assert.ok(deliveries.rows.every(row => !Buffer.from(row.payload_ciphertext).includes(Buffer.from(emails.student))));

      const beforeDenied = flow.rowCount;
      for (const tenantId of [tenantOff, tenantExpired]) {
        const ctx = await context(tenantId);
        assert.equal(ctx.response.status, 200);
        assert.equal(ctx.response.body.methods.includes('EMAIL_OTP'), false);
        const blocked = await requestOtp(ctx, emails.student);
        assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
        assert.equal(blocked.body.code, 'AUTH_EMAIL_CHANNEL_UNAVAILABLE');
      }
      const suspendedContext = await context(tenantSuspended);
      assert.equal(suspendedContext.response.status, 200);
      await ownerPool.query('UPDATE tenants SET status=$2 WHERE id=$1', [tenantSuspended, 'SUSPENDED']);
      const suspendedRequest = await requestOtp(suspendedContext, emails.student);
      assert.equal(suspendedRequest.status, 409);
      assert.equal(suspendedRequest.body.code, 'AUTH_EMAIL_CHANNEL_UNAVAILABLE');
      const afterDenied = await ownerPool.query(`SELECT count(*)::int AS n FROM ${authSchema}.email_flows`);
      assert.equal(afterDenied.rows[0].n, beforeDenied, 'política desactivada/vencida y tenant suspendido no crean flujo');
      const deliveryCount = await ownerPool.query(`SELECT count(*)::int AS n FROM ${authSchema}.email_deliveries`);
      assert.equal(deliveryCount.rows[0].n, beforeDenied, 'los casos bloqueados no encolan correo');

      assert.equal(JSON.stringify(results[0].body).includes('estudiante'), false);
      assert.equal(JSON.stringify(results[0].body).includes('tenantId'), false);
      const crossTenantCookie = new Map(activeContext.cookies);
      crossTenantCookie.set('poc-tenant', tenantOff);
      const crossTenantBlocked = await request(app).post('/api/v1/auth/email/request')
        .set({ Origin: origin, Cookie: cookieHeader(crossTenantCookie), 'x-csrf-token': activeContext.csrf })
        .send({ email: emails.student, channel: 'EMAIL_OTP', tenantHint: tenantA });
      assert.equal(crossTenantBlocked.status, 409, 'cookie/context tenant is revalidated and body hint cannot override it');
      assert.equal(crossTenantBlocked.body.code, 'AUTH_EMAIL_CHANNEL_UNAVAILABLE');

    });
  } finally {
    if (poolModule?.closeDbPool) await poolModule.closeDbPool();
    for (const key of keys) {
      if (original[key] === undefined) delete process.env[key];
      else process.env[key] = original[key];
    }
  }
});
