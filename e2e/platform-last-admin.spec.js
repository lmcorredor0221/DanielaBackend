import { test, expect } from '@playwright/test';
import crypto from 'node:crypto';
import { E2EHarness } from './fixtures/harness.js';
import { signAccessToken } from '../apps/api/dist/security/tokens.js';
import { createSession } from '../apps/api/dist/security/sessions.js';

test.describe('AP-05-02 guard del último administrador', () => {
  let harness;

  test.beforeAll(async () => {
    harness = new E2EHarness();
    await harness.start();
  });

  test.afterAll(async () => {
    await harness.stop();
  });

  test('serializa democión y baja concurrentes y presenta 409 recuperable en la interfaz', async ({ browser }) => {
    const suffix = crypto.randomBytes(5).toString('hex');
    const tenantId = `ap05_admin_${suffix}`;
    const userA = `ap05_a_${suffix}`;
    const userB = `ap05_b_${suffix}`;
    const invited = `ap05_invited_${suffix}`;
    const now = Date.now();

    await harness.pool.query(
      `INSERT INTO tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
       VALUES($1,$2,$3,'','MINORS_STRICT_LEY1581',TRUE,'ACTIVE','{}','{}',$4,$4);`,
      [tenantId, tenantId, `Tenant ${suffix}`, now]
    );
    for (const [id, role, status] of [[userA, 'admin', 'ACTIVE'], [userB, 'admin', 'ACTIVE'], [invited, 'admin', 'INVITED']]) {
      await harness.pool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$2,$3,$1,$4,'local',$5,$6);`,
        [id, tenantId, `${id}@example.test`, role, status, now]
      );
    }

    const tokens = new Map();
    for (const id of [userA, userB]) {
      const session = await createSession(harness.pool, { tenantId, userId: id, userAgent: 'AP-05-02-E2E' });
      tokens.set(id, await signAccessToken({ sub: id, tid: tenantId, role: 'admin', sid: session.session.id, email: `${id}@example.test` }));
    }

    const mutate = async (userId, method, path, body) => fetch(`${harness.apiUrl}${path}`, {
      method,
      headers: { authorization: `Bearer ${tokens.get(userId)}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {})
    });
    const results = await Promise.all([
      mutate(userA, 'PUT', `/api/v1/academic/users/${userA}/role`, { role: 'docente' }),
      mutate(userB, 'DELETE', `/api/v1/academic/users/${userB}`)
    ]);
    const statuses = results.map(result => result.status).sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);
    const conflict = results.find(result => result.status === 409);
    expect((await conflict.json()).code).toBe('LAST_ACTIVE_ADMIN_REQUIRED');

    const activeAdmin = (await harness.pool.query(
      `SELECT id FROM users WHERE tenant_id=$1 AND role='admin' AND status='ACTIVE';`, [tenantId]
    )).rows;
    expect(activeAdmin).toHaveLength(1);
    const remainingId = activeAdmin[0].id;
    const remainingToken = tokens.get(remainingId);
    expect(remainingToken).toBeTruthy();

    const forbiddenDeactivate = await mutate(remainingId, 'DELETE', `/api/v1/academic/users/${remainingId}`);
    expect(forbiddenDeactivate.status).toBe(409);
    expect((await forbiddenDeactivate.json()).code).toBe('LAST_ACTIVE_ADMIN_REQUIRED');

    const context = await browser.newContext();
    const page = await context.newPage();
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    try {
      await context.addCookies([{ name: 'at', value: remainingToken, url: harness.webUrl, httpOnly: true, sameSite: 'Lax' }]);
      await page.goto(`${harness.webUrl}/#/admin/users`);
      await page.waitForFunction(() => window.App?.S?.().session?.auth === true);
      const email = `${remainingId}@example.test`;
      const row = page.locator('#view tr').filter({ hasText: email });
      await expect(row).toHaveCount(1);
      await expect(row.locator('select')).toHaveValue('admin');
      await row.locator('select').selectOption('docente');
      await expect(page.locator('#toasts')).toContainText('La institución debe conservar al menos un administrador activo.');
      await expect(row.locator('select')).toHaveValue('admin');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }

    const final = await harness.pool.query(
      `SELECT role,status FROM users WHERE tenant_id=$1 AND id=$2;`, [tenantId, remainingId]
    );
    expect(final.rows[0]).toEqual({ role: 'admin', status: 'ACTIVE' });
    expect((await harness.pool.query('SELECT status FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, invited])).rows[0].status).toBe('INVITED');
  });
});
