import test from 'node:test';
import assert from 'node:assert/strict';
import { assertDisposableDatabase } from './helpers/db.js';
import { withMtFixture } from './helpers/mt-fixture.js';

test('MT00a-T01 aislamiento de tenant, sesión real, roles y limpieza del fixture', async () => {
  assert.throws(
    () => assertDisposableDatabase('postgres://local.test/user@127.0.0.1:5432/plataforma_pedagogica'),
    /no está identificada como desechable/
  );

  const { cleanup } = await withMtFixture(async fixture => {
    const { tenants, actors, tokens, sessions, academic, roleSnapshot, baseUrl, assertTenantContext } = fixture;
    assert.notEqual(tenants.A, tenants.B);
    assert.match(fixture.schemaName, /^test_[a-z0-9_]+$/);
    assert.equal(roleSnapshot.schema_name, fixture.schemaName);
    assert.equal(roleSnapshot.current_user, roleSnapshot.session_user);
    assert.equal(roleSnapshot.schema_owner, roleSnapshot.session_user);
    for (const key of ['session_user_can_login', 'session_user_superuser', 'session_user_bypass_rls', 'session_user_can_create_database', 'session_user_can_create_role', 'app_rw_member', 'platform_rw_member', 'platform_provisioner_member']) {
      assert.equal(typeof roleSnapshot[key], 'boolean', `Debe medir el atributo ${key}`);
    }
    const appRole = roleSnapshot.roleDefinitions.find(role => role.rolname === 'app_rw');
    assert.ok(appRole, 'app_rw existe después de las migraciones');
    assert.equal(appRole.rolcanlogin, false);
    assert.equal(appRole.rolsuper, false);
    assert.equal(appRole.rolbypassrls, false);
    assert.ok(roleSnapshot.roleDefinitions.some(role => role.rolname === 'platform_rw'));
    assert.ok(roleSnapshot.roleDefinitions.some(role => role.rolname === 'platform_provisioner'));

    const aScope = await assertTenantContext(tenants.A, async client => {
      const result = await client.query(`
        SELECT current_user AS runtime_role,
               current_setting('app.tenant_id') AS tenant_context,
               (SELECT count(*)::int FROM users WHERE tenant_id=ANY($1::varchar[])) AS visible_users,
               (SELECT count(*)::int FROM academic_periods WHERE tenant_id=$2) AS visible_periods
      `, [[tenants.A, tenants.B], tenants.A]);
      return result.rows[0];
    });
    assert.equal(aScope.runtime_role, 'app_rw');
    assert.equal(aScope.tenant_context, tenants.A);
    assert.equal(aScope.visible_users, 3, 'tenant A sees its three fixture users, not tenant B');
    assert.equal(aScope.visible_periods, 2, 'tenant A has two independent academic periods');

    const bScope = await assertTenantContext(tenants.B, async client => {
      const result = await client.query(`
        SELECT current_user AS runtime_role,
               current_setting('app.tenant_id') AS tenant_context,
               (SELECT count(*)::int FROM users WHERE tenant_id=ANY($1::varchar[])) AS visible_users,
               (SELECT count(*)::int FROM academic_periods WHERE tenant_id=$2) AS visible_periods
      `, [[tenants.A, tenants.B], tenants.B]);
      return result.rows[0];
    });
    assert.equal(bScope.runtime_role, 'app_rw');
    assert.equal(bScope.tenant_context, tenants.B);
    assert.equal(bScope.visible_users, 1, 'tenant B sees only its administrator');
    assert.equal(bScope.visible_periods, 1);

    for (const key of ['adminA', 'teacherA', 'studentA', 'adminB']) {
      assert.ok(sessions[key]?.session?.id, `${key} has a persisted session id`);
      assert.ok(tokens[key], `${key} has a signed access token`);
    }
    const me = await fetch(`${baseUrl}/api/v1/auth/me`, {
      headers: { Authorization: `Bearer ${tokens.adminA}` }
    });
    assert.equal(me.status, 200, 'the API accepts a token backed by a persisted session and sid');
    const meBody = await me.json();
    assert.equal(meBody.tenantId, tenants.A);
    assert.equal(meBody.userId, actors.adminA.id);
    assert.equal(meBody.role, 'admin');
    assert.equal(academic.periodA1.length > 0, true);
    assert.equal(academic.periodA2.length > 0, true);
  });

  assert.equal(cleanup.deletedFixtureTenants, 2);
  assert.equal(cleanup.schemaDropped, true);
  assert.equal(cleanup.schemaScoped, true);
  for (const residuals of Object.values(cleanup.residuals)) {
    assert.deepEqual(residuals, { users: 0, periods: 0, auth_sessions: 0, faculties: 0, subjects: 0, class_sections: 0 });
  }
});
