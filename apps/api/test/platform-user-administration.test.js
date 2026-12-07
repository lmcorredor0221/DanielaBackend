import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { PgAuditRepository, PgUserAdministrationRepository } from '../dist/infrastructure/pg/index.js';

function auditEvent(tenantId, action, entityId, metadata = {}) {
  return {
    id: `aud_${crypto.randomUUID()}`,
    tenantId,
    actorId: 'admin_actor',
    actorRole: 'admin',
    action,
    entity: 'user',
    entityId,
    correlationId: `cor_${crypto.randomUUID()}`,
    timestamp: Date.now(),
    metadata
  };
}

async function addUser(pool, tenantId, id, role, status = 'ACTIVE') {
  await pool.query(
    `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
     VALUES($1,$2,$3,$4,$5,'local',$6,$7);`,
    [id, tenantId, `${id}@example.test`, id, role, status, Date.now()]
  );
  await pool.query(
    `INSERT INTO auth_sessions(id,tenant_id,user_id,family_id,refresh_token_hash,expires_at,revoked,created_at,last_used_at)
     VALUES($1,$2,$3,$4,$5,$6,FALSE,$7,$7);`,
    [`ses_${id}`, tenantId, id, `fam_${id}`, crypto.randomBytes(32).toString('hex'), Date.now() + 60_000, Date.now()]
  );
}

test('AP-05-02 protege al último administrador activo y confirma rol, sesión y auditoría de forma atómica', async () => {
  await withTestDb(async (pool, { schemaName }) => {
    const tenantId = `ap05_02_${crypto.randomBytes(5).toString('hex')}`;
    await pool.query(
      `INSERT INTO tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
       VALUES($1,$2,'Tenant AP05-02','', 'MINORS_STRICT_LEY1581', TRUE, 'ACTIVE', '{}','{}',$3,$3);`,
      [tenantId, tenantId, Date.now()]
    );
    await addUser(pool, tenantId, 'admin_ap05_a', 'admin');
    await addUser(pool, tenantId, 'admin_ap05_b', 'admin');
    await addUser(pool, tenantId, 'admin_ap05_invited', 'admin', 'INVITED');
    await addUser(pool, tenantId, 'teacher_ap05', 'docente');

    const auditRepo = new PgAuditRepository(pool);
    const users = new PgUserAdministrationRepository(pool, auditRepo);

    // Mantener bloqueada la fila del tenant hasta que las dos peticiones estén en vuelo.
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT id FROM "${schemaName}".tenants WHERE id=$1 FOR UPDATE;`, [tenantId]);
    const concurrent = Promise.allSettled([
      users.changeRole({
        tenantId, userId: 'admin_ap05_a', role: 'docente',
        audit: auditEvent(tenantId, 'CAMBIAR_ROL_USUARIO', 'admin_ap05_a')
      }),
      users.deactivate({
        tenantId, userId: 'admin_ap05_b',
        audit: auditEvent(tenantId, 'DAR_DE_BAJA_USUARIO', 'admin_ap05_b')
      })
    ]);
    await new Promise(resolve => setTimeout(resolve, 100));
    await blocker.query('COMMIT');
    blocker.release();

    const outcomes = await concurrent;
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    const rejected = outcomes.find(result => result.status === 'rejected');
    assert.equal(rejected.reason.code, 'LAST_ACTIVE_ADMIN_REQUIRED');
    assert.equal(rejected.reason.status, 409);

    const snapshot = await pool.query(
      `SELECT count(*)::int AS active_admins FROM users
       WHERE tenant_id=$1 AND role='admin' AND status='ACTIVE';`, [tenantId]
    );
    assert.equal(snapshot.rows[0].active_admins, 1, 'una operación concurrente no debe dejar cero administradores activos');

    const [a, b] = await Promise.all([
      pool.query('SELECT role,status FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, 'admin_ap05_a']),
      pool.query('SELECT role,status FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, 'admin_ap05_b'])
    ]);
    const changedId = a.rows[0].role === 'admin' && a.rows[0].status === 'ACTIVE' ? 'admin_ap05_b' : 'admin_ap05_a';
    const changedSession = await pool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantId, changedId]);
    assert.equal(changedSession.rows[0].revoked, true, 'el rol o la baja y la revocación comparten commit');
    const successfulAudits = await pool.query(
      `SELECT action,entity_id,metadata FROM audit_events WHERE tenant_id=$1 AND action IN ('CAMBIAR_ROL_USUARIO','DAR_DE_BAJA_USUARIO')`, [tenantId]
    );
    assert.equal(successfulAudits.rowCount, 1, 'solo la mutación confirmada deja auditoría');
    const expectedAction = changedId === 'admin_ap05_a' ? 'CAMBIAR_ROL_USUARIO' : 'DAR_DE_BAJA_USUARIO';
    assert.equal(successfulAudits.rows[0].action, expectedAction);

    const remainingId = changedId === 'admin_ap05_a' ? 'admin_ap05_b' : 'admin_ap05_a';
    await assert.rejects(
      users.changeRole({ tenantId, userId: remainingId, role: 'docente', audit: auditEvent(tenantId, 'CAMBIAR_ROL_USUARIO', remainingId) }),
      { code: 'LAST_ACTIVE_ADMIN_REQUIRED', status: 409 }
    );
    await assert.rejects(
      users.deactivate({ tenantId, userId: remainingId, audit: auditEvent(tenantId, 'DAR_DE_BAJA_USUARIO', remainingId) }),
      { code: 'LAST_ACTIVE_ADMIN_REQUIRED', status: 409 },
      'el administrador INVITED no satisface el mínimo'
    );
    assert.equal((await pool.query('SELECT status,role FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, remainingId])).rows[0].status, 'ACTIVE');

    // Los cambios ordinarios a usuarios no administradores siguen disponibles.
    await users.changeRole({ tenantId, userId: 'teacher_ap05', role: 'estudiante', audit: auditEvent(tenantId, 'CAMBIAR_ROL_USUARIO', 'teacher_ap05') });
    assert.deepEqual((await pool.query('SELECT role FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, 'teacher_ap05'])).rows[0], { role: 'estudiante' });
    assert.equal((await pool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantId, 'teacher_ap05'])).rows[0].revoked, true);

    await pool.query(`CREATE FUNCTION "${schemaName}".ap05_fail_user_audit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.action='CAMBIAR_ROL_USUARIO' THEN RAISE EXCEPTION 'AP05_USER_AUDIT_FAILURE'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ap05_fail_user_audit BEFORE INSERT ON "${schemaName}".audit_events
      FOR EACH ROW EXECUTE FUNCTION "${schemaName}".ap05_fail_user_audit()`);
    await addUser(pool, tenantId, 'teacher_ap05_rollback', 'docente');
    try {
      await assert.rejects(users.changeRole({
        tenantId, userId: 'teacher_ap05_rollback', role: 'estudiante',
        audit: auditEvent(tenantId, 'CAMBIAR_ROL_USUARIO', 'teacher_ap05_rollback')
      }), /AP05_USER_AUDIT_FAILURE/);
      assert.equal((await pool.query('SELECT role FROM users WHERE tenant_id=$1 AND id=$2', [tenantId, 'teacher_ap05_rollback'])).rows[0].role, 'docente');
      assert.equal((await pool.query('SELECT revoked FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2', [tenantId, 'teacher_ap05_rollback'])).rows[0].revoked, false);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ap05_fail_user_audit ON "${schemaName}".audit_events`);
      await pool.query(`DROP FUNCTION IF EXISTS "${schemaName}".ap05_fail_user_audit()`);
    }
  });
});
