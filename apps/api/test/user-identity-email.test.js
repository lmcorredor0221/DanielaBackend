import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { app } from '../dist/server.js';
import { getDbPool } from '../dist/db/pool.js';
import { createSession } from '../dist/security/sessions.js';
import { signAccessToken } from '../dist/security/tokens.js';
import { PgUserRepository } from '../dist/infrastructure/pg/index.js';
import { User } from '@plataforma/domain';
import { withTestDb } from './helpers/db.js';

test('ID02a-T01 normaliza identidad por tenant, conserva presentación y expone estado derivado', async () => {
  const pool = getDbPool();
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
  const tenantA = 'mt_id02a_a_' + suffix;
  const tenantB = 'mt_id02a_b_' + suffix;
  const slugA = 'mt-id02a-a-' + suffix;
  const slugB = 'mt-id02a-b-' + suffix;
  const now = Date.now();
  const repo = new PgUserRepository(pool);
  let server;

  async function addTenant(id, slug) {
    await pool.query(
      'INSERT INTO tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at) ' +
      "VALUES($1,$2,$3,$4,'MINORS_STRICT_LEY1581',true,'ACTIVE','{}','{}',$5,$5)",
      [id, slug, slug, slug + '.example.invalid', now]
    );
  }

  try {
    await addTenant(tenantA, slugA);
    await addTenant(tenantB, slugB);
    const admin = new User('usr_mt_id02a_admin_' + suffix, tenantA, 'Admin-' + suffix + '@example.invalid', 'ID02a admin', 'admin', 'local', 'ACTIVE', now);
    await repo.save(admin);
    const session = await createSession(pool, { tenantId: tenantA, userId: admin.id, authMethod: 'LOCAL', authPolicyVersion: 1 });
    const token = await signAccessToken({ sub: admin.id, tid: tenantA, role: 'admin', email: admin.email, sid: session.session.id });
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const baseUrl = 'http://127.0.0.1:' + server.address().port;
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };

    const create = await fetch(baseUrl + '/api/v1/academic/users', {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Correo mixto', email: '  MiXeD-' + suffix + '@Example.Invalid  ', role: 'estudiante' })
    });
    assert.equal(create.status, 201, await create.clone().text());
    const created = await create.json();
    assert.equal(created.user.email, 'MiXeD-' + suffix + '@Example.Invalid', 'se recortan espacios externos y se conserva el casing');
    assert.equal(created.user.accessState, 'ACCESS_PENDING', 'ACTIVE no implica que exista credencial');

    const byNormalizedEmail = await repo.findByEmail(tenantA, ' mixed-' + suffix + '@example.invalid ');
    assert.equal(byNormalizedEmail.id, created.user.id);
    assert.equal(byNormalizedEmail.email, created.user.email);

    const sameEmailOtherTenant = new User('usr_mt_id02a_b_' + suffix, tenantB, created.user.email.toUpperCase(), 'Misma dirección en B', 'estudiante', 'local', 'ACTIVE', now);
    await repo.save(sameEmailOtherTenant);
    assert.equal((await repo.findByEmail(tenantB, created.user.email)).id, sameEmailOtherTenant.id);

    await assert.rejects(
      repo.save(new User('usr_mt_id02a_dup_' + suffix, tenantA, created.user.email.toLowerCase(), 'Duplicado', 'estudiante', 'local', 'ACTIVE', now)),
      error => error?.code === '23505' && error?.constraint === 'uq_users_tenant_normalized_email'
    );

    const raceEmail = 'race-' + suffix + '@example.invalid';
    const raceResponses = await Promise.all(['Race-' + suffix + '@Example.Invalid', ' race-' + suffix + '@example.invalid '].map(email =>
      fetch(baseUrl + '/api/v1/academic/users', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: 'Carrera', email, role: 'estudiante' })
      })
    ));
    assert.deepEqual(raceResponses.map(response => response.status).sort(), [201, 409]);

    const invited = new User('usr_mt_id02a_invited_' + suffix, tenantA, 'invited-' + suffix + '@example.invalid', 'Invitado', 'docente', 'local', 'INVITED', now);
    await repo.save(invited);
    const localPasswordHash = 'synthetic-password-hash-never-return';
    await pool.query(
      "INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at) VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)",
      ['idt_mt_id02a_' + suffix, tenantA, admin.id, 'local-' + suffix, localPasswordHash, now]
    );
    const listed = await fetch(baseUrl + '/api/v1/academic/users', { headers: { Authorization: 'Bearer ' + token } });
    assert.equal(listed.status, 200);
    const users = (await listed.json()).users;
    assert.equal(users.find(user => user.id === admin.id).accessState, 'LOCAL_READY');
    assert.equal(users.find(user => user.id === invited.id).accessState, 'INVITATION_PENDING');
    assert.equal(users.find(user => user.id === created.user.id).accessState, 'ACCESS_PENDING');
    assert.equal(JSON.stringify(users).includes(localPasswordHash), false, 'no se expone password_hash');
  } finally {
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(resolve));
    }
    await pool.query('DELETE FROM tenants WHERE id = ANY($1::varchar[])', [[tenantA, tenantB]]).catch(() => {});
  }
});

test('ID02a-T01 migración aborta ante colisiones legacy sin fusionar datos', async () => {
  await withTestDb(async pool => {
    await pool.query('CREATE TABLE users(tenant_id varchar(64) NOT NULL,email varchar(255) NOT NULL,id varchar(64) NOT NULL)');
    await pool.query("INSERT INTO users(tenant_id,email,id) VALUES('tenant-a',' Legacy@Example.edu ','user-a'),('tenant-a','legacy@example.edu','user-b')");
    const migration = fs.readFileSync(new URL('../../../db/migrations/0097_mt_user_email_identity.sql', import.meta.url), 'utf8');
    await assert.rejects(pool.query(migration), error =>
      error?.code === '23505' &&
      error?.constraint === 'uq_users_tenant_normalized_email' &&
      /1 normalized collision group/.test(error.message)
    );
    const count = await pool.query('SELECT count(*)::int AS users FROM users');
    const index = await pool.query("SELECT to_regclass(current_schema() || '.uq_users_tenant_normalized_email') AS index_name");
    assert.equal(count.rows[0].users, 2, 'la migración no fusiona ni elimina cuentas');
    assert.equal(index.rows[0].index_name, null, 'no queda un índice parcialmente aplicado');
  }, { migrate: false });
});
