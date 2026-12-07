import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { loadPlatformConfig } from '../dist/config/platform-config.js';
import { createPlatformApp } from '../dist/platform-app.js';
import { bootstrapPlatformAdmin } from '../dist/security/platform-bootstrap.service.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }
function key(label) { return `${label}:${crypto.randomUUID()}`; }

test('AP-11-02a contract periods, revisions, cost audit, tenant isolation and platform capability access', async () => {
  await withTestDb(async (pool, { platformSchemaName, testUrl }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantA = `ap11la_${suffix}`;
    const tenantB = `ap11lb_${suffix}`;
    const now = Date.now();
    const start1 = Date.parse('2027-08-01T05:00:00.000Z');
    const end1 = Date.parse('2027-12-01T05:00:00.000Z');
    const start2 = Date.parse('2028-02-01T05:00:00.000Z');
    const end2 = Date.parse('2028-06-01T05:00:00.000Z');
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,'Tenant Licenses A','','ACTIVE',$3,$3),($2,$2,'Tenant Licenses B','','ACTIVE',$3,$3)`, [tenantA, tenantB, now]);
    const academicA = `acad_${suffix}`;
    const academicB = `acad_b_${suffix}`;
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
      VALUES($1,$2,'2027-2',false,$3,$4)`, [academicA, tenantA, start1, end1]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
      VALUES($1,$2,'2027-2',false,$3,$4)`, [academicB, tenantB, start1, end1]);

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool, connectionString }) => {
      const account = { username: `ap11licenses_${suffix}`, password: 'AP11-local-admin-password-2026!' };
      await bootstrapPlatformAdmin(platformPool, platformSchemaName, { action: 'create', ...account });
      const config = loadPlatformConfig({ NODE_ENV: 'test', PLATFORM_DATABASE_URL: connectionString,
        PLATFORM_JWT_SECRET: crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA: platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS: 'http://127.0.0.1:43129' });
      const app = createPlatformApp(platformPool, config);
      const server = await new Promise(resolve => { const listener = app.listen(0, '127.0.0.1', () => resolve(listener)); });
      try {
        const base = `http://127.0.0.1:${server.address().port}`;
        const origin = 'http://127.0.0.1:43129';
        const jar = new Map();
        async function call(path, options = {}, cookies = jar) {
          const headers = new Headers({ origin, ...(options.headers || {}) });
          if (options.body !== undefined) headers.set('content-type', 'application/json');
          if (cookies.size) headers.set('cookie', cookieHeader(cookies));
          const csrf = cookies.get('platform_csrf');
          if (options.write && csrf) headers.set('x-platform-csrf', csrf);
          const response = await fetch(`${base}${path}`, { method: options.method || 'GET', headers,
            body: options.body === undefined ? undefined : JSON.stringify(options.body) });
          captureCookies(response.headers, cookies);
          return response;
        }
        const login = await call('/api/v1/platform/auth/login', { method: 'POST', body: account });
        assert.equal(login.status, 200);

        const pathA = `/api/v1/platform/tenants/${tenantA}/license-periods`;
        const pathB = `/api/v1/platform/tenants/${tenantB}/license-periods`;
        assert.equal((await call(pathA, {}, new Map())).status, 401, 'la lectura requiere sesión global');

        async function createPeriod(name, startAt, endAt, academicPeriodId, idem = key('create')) {
          const response = await call(pathA, { method: 'POST', write: true, body: {
            idempotencyKey: idem, name, ...(academicPeriodId ? { academicPeriodId } : {}), timezone: 'America/Bogota',
            startAt, endAt, contractReference: `${name}-contract`
          } });
          return { response, body: await response.clone().json() };
        }
        const firstKey = key('create');
        const first = await createPeriod('Agosto–noviembre 2027', start1, end1, academicA, firstKey);
        assert.equal(first.response.status, 201, JSON.stringify(first.body));
        assert.equal(first.body.periodStatus, 'DRAFT');
        assert.equal(first.body.academicPeriodId, academicA);
        const firstRetry = await createPeriod('Agosto–noviembre 2027', start1, end1, academicA, firstKey);
        assert.equal(firstRetry.response.status, 201);
        assert.equal(firstRetry.body.id, first.body.id, 'la clave idempotente devuelve el mismo período');
        const second = await createPeriod('Febrero–mayo 2028', start2, end2);
        assert.equal(second.response.status, 201, JSON.stringify(second.body));

        async function command(periodId, name, action, body) {
          const response = await call(`${pathA}/${periodId}/${action}`, { method: 'POST', write: true, body });
          return { response, body: await response.clone().json() };
        }
        const confirmFirstKey = key('confirm');
        const invalidConfirmation = await command(first.body.id, '', 'confirm', {
          expectedVersion: 0, capacity: 0, contractTotal: 6000, currency: 'COP', taxBasis: 'EXCLUDED',
          effectiveAt: start1, reason: 'Contrato inicial del período 2027', idempotencyKey: key('confirm-invalid')
        });
        assert.equal(invalidConfirmation.response.status, 400);
        assert.match(invalidConfirmation.body.detail, /licencias contratadas/);
        assert.match(invalidConfirmation.body.detail, /No se guardó ningún cambio/);
        const confirmFirstBody = {
          expectedVersion: 0, capacity: 5000, contractTotal: 50000000, currency: 'COP', taxBasis: 'EXCLUDED',
          effectiveAt: start1, reason: 'Contrato inicial del período 2027', idempotencyKey: confirmFirstKey
        };
        const confirmedFirst = await command(first.body.id, '', 'confirm', confirmFirstBody);
        assert.equal(confirmedFirst.response.status, 200, JSON.stringify(confirmedFirst.body));
        assert.equal(confirmedFirst.body.statusValue, 'CONFIRMED');
        const confirmedFirstRetry = await command(first.body.id, '', 'confirm', confirmFirstBody);
        assert.equal(confirmedFirstRetry.response.status, 200);
        assert.equal(confirmedFirstRetry.body.currentRevision, 1, 'repetir la misma confirmación no duplica la revisión');
        const confirmedSecond = await command(second.body.id, '', 'confirm', {
          expectedVersion: 0, capacity: 5100, taxBasis: 'NOT_APPLICABLE', effectiveAt: start2,
          reason: 'Contrato independiente del período 2028', idempotencyKey: key('confirm')
        });
        assert.equal(confirmedSecond.response.status, 200, JSON.stringify(confirmedSecond.body));

        const overlap = await createPeriod('Ventana solapada', Date.parse('2027-10-01T05:00:00.000Z'), Date.parse('2028-01-01T05:00:00.000Z'));
        assert.equal(overlap.response.status, 201);
        const overlapConfirm = await command(overlap.body.id, '', 'confirm', {
          expectedVersion: 0, capacity: 100, effectiveAt: Date.parse('2027-10-01T05:00:00.000Z'),
          reason: 'Prueba de ventana solapada', idempotencyKey: key('confirm')
        });
        assert.equal(overlapConfirm.response.status, 409);
        assert.equal(overlapConfirm.body.status, 'LICENSE_PERIOD_OVERLAP');
        const invalidCapacity = await command(overlap.body.id, '', 'confirm', {
          expectedVersion: 0, capacity: 0, effectiveAt: Date.parse('2027-10-01T05:00:00.000Z'),
          reason: 'Capacidad inválida', idempotencyKey: key('confirm')
        });
        assert.equal(invalidCapacity.response.status, 400);

        const concurrentStartA = Date.parse('2030-01-01T05:00:00Z');
        const concurrentEndA = Date.parse('2030-03-01T05:00:00Z');
        const concurrentStartB = Date.parse('2030-02-01T05:00:00Z');
        const concurrentEndB = Date.parse('2030-04-01T05:00:00Z');
        const concurrentA = await createPeriod('Concurrente A', concurrentStartA, concurrentEndA);
        const concurrentB = await createPeriod('Concurrente B', concurrentStartB, concurrentEndB);
        const decisions = await Promise.all([
          command(concurrentA.body.id, '', 'confirm', { expectedVersion: 0, capacity: 20, effectiveAt: concurrentStartA,
            reason: 'Confirmación concurrente A', idempotencyKey: key('parallel') }),
          command(concurrentB.body.id, '', 'confirm', { expectedVersion: 0, capacity: 21, effectiveAt: concurrentStartB,
            reason: 'Confirmación concurrente B', idempotencyKey: key('parallel') })
        ]);
        assert.deepEqual(decisions.map(result => result.response.status).sort(), [200, 409],
          'el lock de tenant impide confirmar concurrentemente dos ventanas solapadas');

        const amended = await command(first.body.id, '', 'amendments', {
          expectedVersion: 1, capacity: 5200, unitPrice: 10000, currency: 'COP', taxBasis: 'EXCLUDED',
          effectiveAt: Date.parse('2027-09-01T05:00:00.000Z'), reason: 'Ampliación documentada de capacidad', idempotencyKey: key('amend')
        });
        assert.equal(amended.response.status, 200, JSON.stringify(amended.body));
        assert.equal(amended.body.currentRevision, 2);
        const periods = await (await call(pathA)).json();
        assert.equal(periods.periods.find(item => item.id === first.body.id).capacity, 5200);
        assert.equal(periods.periods.find(item => item.id === second.body.id).capacity, 5100);
        const isolated = await (await call(pathB)).json();
        assert.deepEqual(isolated.periods, [], 'Tenant B nunca ve contratos de A');
        const crossTenantHistory = await call(`/api/v1/platform/tenants/${tenantB}/license-periods/${first.body.id}/history`);
        assert.equal(crossTenantHistory.status, 404, 'un período de A no es visible dentro del ámbito B');

        const historyPath = `${pathA}/${first.body.id}/history`;
        const history = await (await call(historyPath)).json();
        assert.equal(history.revisions.length, 2);
        assert.equal(history.revisions[1].previousVersion, 1);
        assert.equal(history.revisions[1].capacity, 5200);

        const costPath = `${pathA}/${first.body.id}/cost-entries`;
        const unlinkedAiCost = await call(costPath, { method: 'POST', write: true, body: {
          idempotencyKey: key('ai-cost'), category: 'AI_RECONCILED', amount: 1, currency: 'USD',
          serviceFrom: start1, serviceTo: end1, sourceType: 'INVOICE', sourceReference: `ai-invoice-${suffix}`,
          allocationMethod: 'DIRECT'
        } });
        assert.equal(unlinkedAiCost.status, 400, 'costo IA exige referencia de conciliación para evitar duplicar el ledger');
        const cost = await call(costPath, { method: 'POST', write: true, body: {
          idempotencyKey: key('cost'), category: 'INFRASTRUCTURE', amount: 250000, currency: 'COP',
          serviceFrom: start1, serviceTo: end1, sourceType: 'DOCUMENT', sourceReference: `invoice-${suffix}`,
          allocationMethod: 'DIRECT', note: 'Costo de fixture con soporte documental'
        } });
        assert.equal(cost.status, 201, await cost.clone().text());
        const costBody = await cost.json();
        const reversalKey = key('reverse');
        const reversed = await call(`${costPath}/${costBody.id}/reversal`, { method: 'POST', write: true, body: {
          idempotencyKey: reversalKey, reason: 'Corrección de fixture'
        } });
        assert.equal(reversed.status, 200, await reversed.clone().text());
        const reversalRetry = await call(`${costPath}/${costBody.id}/reversal`, { method: 'POST', write: true, body: {
          idempotencyKey: reversalKey, reason: 'Corrección de fixture'
        } });
        assert.equal(reversalRetry.status, 200, 'repetir la misma reversión es idempotente');
        const changedReversal = await call(`${costPath}/${costBody.id}/reversal`, { method: 'POST', write: true, body: {
          idempotencyKey: reversalKey, reason: 'Otro motivo con la misma clave'
        } });
        assert.equal(changedReversal.status, 409, 'una clave repetida con otros datos no se acepta');
        const costs = await (await call(costPath)).json();
        assert.equal(costs.costEntries.length, 1);
        assert.equal(costs.costEntries[0].reversalReason, 'Corrección de fixture');

        const invalid = await call(pathA, { method: 'POST', write: true, body: {
          idempotencyKey: key('invalid'), name: 'Fecha inválida', timezone: 'America/Bogota', startAt: end1, endAt: end1
        } });
        assert.equal(invalid.status, 400);
        const wrongAcademicTenant = await call(pathA, { method: 'POST', write: true, body: {
          idempotencyKey: key('academic'), name: 'Referencia académica cruzada', academicPeriodId: academicB,
          timezone: 'America/Bogota', startAt: Date.parse('2029-01-01T05:00:00Z'), endAt: Date.parse('2029-02-01T05:00:00Z')
        } });
        assert.equal(wrongAcademicTenant.status, 422, 'la FK compuesta rechaza una referencia de otro tenant');
        const cancelDraft = await command(overlap.body.id, '', 'cancel', {
          expectedVersion: 0, reason: 'Cancelar fixture de solapamiento', idempotencyKey: key('cancel')
        });
        assert.equal(cancelDraft.body.statusValue, 'CANCELLED');
        const closeSecond = await command(second.body.id, '', 'close', {
          expectedVersion: 1, reason: 'Cierre administrativo de fixture', idempotencyKey: key('close')
        });
        assert.equal(closeSecond.body.statusValue, 'CLOSED');

        await assert.rejects(platformPool.query(`SELECT * FROM "${platformSchemaName}".tenant_license_periods`),
          error => error.code === '42501', 'el runtime no tiene lectura directa de las tablas del plano global');
        const audit = await pool.query(`SELECT action,count(*)::integer AS count FROM "${platformSchemaName}".audit_events WHERE target_tenant_id=$1 AND action LIKE 'LICENSE_PERIOD_%' GROUP BY action`, [tenantA]);
        assert.deepEqual(Object.fromEntries(audit.rows.map(row => [row.action, row.count])), {
          LICENSE_PERIOD_CREATED: 5, LICENSE_PERIOD_CONFIRMED: 3, LICENSE_PERIOD_AMENDED: 1,
          LICENSE_PERIOD_CANCELLED: 1, LICENSE_PERIOD_CLOSED: 1
        });
        const untouched = await pool.query(`SELECT
          (SELECT count(*) FROM tenant_ai_configs WHERE tenant_id=$1)::integer AS ai,
          (SELECT count(*) FROM auth_providers WHERE tenant_id=$1)::integer AS auth`, [tenantA]);
        assert.deepEqual(untouched.rows[0], { ai: 0, auth: 0 }, 'AP-11-02a no cambia proveedores ni credenciales');
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    });
  });
});
