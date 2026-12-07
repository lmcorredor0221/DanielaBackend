import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withMtFixture } from './helpers/mt-fixture.js';

const digest = value => crypto.createHash('sha256').update(value).digest('hex');

test('MT98-T01: retención tenant-scoped protege leases activos, acota lotes y conserva trazas', { timeout: 300000 }, async () => {
  const { cleanup } = await withMtFixture(async fixture => {
    const [{ DataLifecycleService }, { PgRosterImportRepository }] = await Promise.all([
      import('../dist/application/data-lifecycle/data-lifecycle.service.js'),
      import('../dist/infrastructure/pg/roster-import.repo.js')
    ]);
    const { apiPool, tenants, actors, academic, assertTenantContext } = fixture;
    const tenantId = tenants.A;
    let now = Date.now();

    await assertTenantContext(tenantId, async client => {
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
        VALUES($1,'ACTIVE',7,$2) ON CONFLICT(tenant_id) DO UPDATE
        SET offering_mode='ACTIVE',offering_revision=7,updated_at=EXCLUDED.updated_at`, [tenantId, now]);
      await client.query(`INSERT INTO subject_offerings
        (id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',7,$5,$6,$6)`,
        [`mt98_off_${crypto.randomUUID()}`, tenantId, academic.subjectA, academic.periodA1, actors.adminA.id, now]);
    });
    const offering = await assertTenantContext(tenantId, async client => (await client.query(
      'SELECT id FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND period_id=$3',
      [tenantId, academic.subjectA, academic.periodA1]
    )).rows[0].id);

    const repository = new PgRosterImportRepository(apiPool);
    const service = new DataLifecycleService(apiPool, {}, () => now);
    const makePreview = async (tag, rowCount) => {
      const id = `mt98_${tag}_${crypto.randomBytes(5).toString('hex')}`;
      const requestId = `mt98_req_${tag}_${crypto.randomBytes(4).toString('hex')}`;
      const rows = Array.from({ length: rowCount }, (_, index) => ({
        rowNumber: index + 2, email: `mt98-${tag}-${index}@fixture.test`, name: `MT98 ${tag} ${index}`,
        outcome: 'CONFLICT', actions: [], conflicts: [{ code: 'FIXTURE', message: 'Conflicto de prueba' }]
      }));
      await repository.createPreview({
        id, tenantId, actorId: actors.adminA.id, requestId, requestSha256: digest(requestId),
        csvSha256: digest(`${tag}:csv`), optionsSha256: digest(`${tag}:options`), offeringId: offering,
        subjectId: academic.subjectA, periodId: academic.periodA1, offeringRevision: 7,
        counts: { totalRows: rowCount, readyRows: 0, noOpRows: 0, conflictRows: rowCount,
          userCreates: 0, enrollments: 0, teacherAssignments: 0 },
        rows, createdAt: now, expiresAt: now + 86_400_000, piiExpiresAt: now + 7 * 86_400_000
      });
      return id;
    };
    const setPiiExpired = async id => assertTenantContext(tenantId, client => client.query(
      `UPDATE roster_import_jobs SET created_at=$3::bigint-3,expires_at=$3::bigint-2,pii_expires_at=$3::bigint-1
       WHERE tenant_id=$1 AND id=$2`, [tenantId, id, now]));
    const counts = async id => assertTenantContext(tenantId, async client => {
      const rows = Number((await client.query('SELECT count(*)::int AS n FROM roster_import_rows WHERE tenant_id=$1 AND job_id=$2', [tenantId, id])).rows[0].n);
      const receipts = Number((await client.query('SELECT count(*)::int AS n FROM roster_import_row_receipts WHERE tenant_id=$1 AND job_id=$2', [tenantId, id])).rows[0].n);
      const result = await client.query('SELECT status,lease_generation,lease_until,failure_code FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      const job = result.rows[0];
      return { rows, receipts, job: { ...job, lease_generation: Number(job.lease_generation),
        lease_until: job.lease_until === null ? null : Number(job.lease_until) } };
    });

    const active = await makePreview('active_lease', 2);
    await repository.queueApply(tenantId, actors.adminA.id, active, 7, now);
    const lease = await repository.claimJob(tenantId, active, 'mt98-worker-active', now, 120_000);
    assert.equal(lease.claimed, true);
    await setPiiExpired(active);
    await assertTenantContext(tenantId, async client => {
      await client.query(`INSERT INTO roster_import_row_receipts(tenant_id,job_id,row_number,status,result_code,completed_at)
        VALUES($1,$2,2,'NOOP','MT98_RECEIPT',$3)`, [tenantId, active, now]);
    });
    const duplicateClaim = await repository.claimJob(tenantId, active, 'mt98-worker-duplicate', now + 1, 120_000);
    assert.equal(duplicateClaim.claimed, false, 'un segundo delivery no cerca un lease activo ni siquiera tras TTL PII');
    assert.equal(duplicateClaim.leaseGeneration, lease.leaseGeneration);

    const queued = await makePreview('queued_locked', 2);
    await repository.queueApply(tenantId, actors.adminA.id, queued, 7, now);
    await setPiiExpired(queued);
    const blocker = await apiPool.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.current_tenant_id',$1,true)", [tenantId]);
      const configuredPath = (await blocker.query('SELECT current_setting(\'search_path\') AS value')).rows[0].value;
      await blocker.query('SET LOCAL ROLE app_rw');
      await blocker.query('SELECT set_config(\'search_path\',$1,true)', [configuredPath]);
      await blocker.query('SELECT id FROM roster_import_jobs WHERE tenant_id=$1 AND id=$2 FOR UPDATE', [tenantId, queued]);

      const duringLock = await service.purgeRetention(tenantId, actors.adminA.id, 'admin');
      assert.equal(duringLock.purgedRosterPiiCount, 0, 'SKIP LOCKED no borra PII de un job que no pudo cercar');
      assert.equal((await counts(queued)).rows, 2);
      assert.equal((await counts(queued)).job.status, 'QUEUED');
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    const afterUnlock = await service.purgeRetention(tenantId, actors.adminA.id, 'admin');
    assert.equal(afterUnlock.purgedRosterPiiCount, 2, 'la siguiente pasada vence el job liberado y purga su PII');
    assert.equal((await counts(queued)).job.status, 'EXPIRED');
    assert.equal((await counts(queued)).rows, 0);

    const batch = await makePreview('bounded', 101);
    await setPiiExpired(batch);
    await assertTenantContext(tenantId, async client => {
      await client.query(`UPDATE roster_import_jobs SET status='COMPLETED',completed_at=$3,updated_at=$3
        WHERE tenant_id=$1 AND id=$2`, [tenantId, batch, now]);
      const rowNumbers = Array.from({ length: 101 }, (_, index) => index + 2);
      await client.query(`INSERT INTO roster_import_row_receipts(tenant_id,job_id,row_number,status,result_code,completed_at)
        SELECT $1,$2,n,'CONFLICT','MT98_RECEIPT',$3 FROM unnest($4::integer[]) AS n`, [tenantId, batch, now, rowNumbers]);
    });

    const expiredInvite = `mt98_exp_inv_${crypto.randomBytes(5).toString('hex')}`;
    const activeInvite = `mt98_active_inv_${crypto.randomBytes(5).toString('hex')}`;
    const foreignInvite = `mt98_foreign_inv_${crypto.randomBytes(5).toString('hex')}`;
    const invitationHashes = { expired: digest(expiredInvite), active: digest(activeInvite), foreign: digest(foreignInvite) };
    await assertTenantContext(tenantId, async client => {
      await client.query(`INSERT INTO user_access_invitations
        (id,tenant_id,user_id,purpose,token_hash,status,created_by,created_at,updated_at,expires_at)
        VALUES($1,$2,$3,'LOCAL_SETUP',$4,'PENDING',$5,$6,$6,$7),
              ($8,$2,$9,'LOCAL_SETUP',$10,'PENDING',$5,$6,$6,$11)`,
        [expiredInvite, tenantId, actors.teacherA.id, invitationHashes.expired, actors.adminA.id, now - 10, now - 1,
          activeInvite, actors.studentA.id, invitationHashes.active, now + 60_000]);
    });
    await assertTenantContext(tenants.B, client => client.query(`INSERT INTO user_access_invitations
      (id,tenant_id,user_id,purpose,token_hash,status,created_by,created_at,updated_at,expires_at)
      VALUES($1,$2,$3,'LOCAL_SETUP',$4,'PENDING',$5,$6,$6,$7)`,
      [foreignInvite, tenants.B, actors.adminB.id, invitationHashes.foreign, actors.adminB.id, now - 10, now - 1]));

    const userCountBefore = await assertTenantContext(tenantId, async client => Number((await client.query(
      'SELECT count(*)::int AS n FROM users WHERE tenant_id=$1', [tenantId])).rows[0].n));
    const first = await service.purgeRetention(tenantId, actors.adminA.id, 'admin');
    assert.ok(first.purgedRosterPiiCount <= 100, 'la purga limita cada llamada a 100 filas');
    assert.equal(first.expiredInvitationsCount, 1, 'sólo expira la invitación vencida del tenant A');
    assert.equal((await counts(active)).rows, 2, 'la retención no borra filas de un job con lease vigente');
    assert.equal((await counts(active)).job.status, 'RUNNING');
    assert.equal((await counts(active)).job.lease_generation, lease.leaseGeneration);
    const afterFirstBatch = await counts(batch);
    assert.equal(afterFirstBatch.rows, 1, 'se conservó exactamente una de 101 filas tras el lote de 100');
    assert.equal(afterFirstBatch.receipts, 101, 'los recibos permanecen aunque se limpien filas PII');
    assert.equal(afterFirstBatch.job.status, 'COMPLETED', 'no se modifica el estado terminal');
    await assert.rejects(repository.errorRows(tenantId, active), error => error?.code === 'PII_PURGED');

    const invitationsAfterFirst = await assertTenantContext(tenantId, async client => (await client.query(
      'SELECT id,status,token_hash FROM user_access_invitations WHERE tenant_id=$1 AND id=ANY($2::varchar[]) ORDER BY id',
      [tenantId, [expiredInvite, activeInvite]])).rows);
    const expiredStored = invitationsAfterFirst.find(row => row.id === expiredInvite);
    const activeStored = invitationsAfterFirst.find(row => row.id === activeInvite);
    assert.equal(expiredStored.status, 'EXPIRED');
    assert.equal(expiredStored.token_hash, invitationHashes.expired, 'se conserva el hash no reversible del bearer');
    assert.equal(activeStored.status, 'PENDING');
    assert.equal(activeStored.token_hash, invitationHashes.active);
    const foreignStatus = await assertTenantContext(tenants.B, async client => (await client.query(
      'SELECT status,token_hash FROM user_access_invitations WHERE tenant_id=$1 AND id=$2', [tenants.B, foreignInvite])).rows[0]);
    assert.equal(foreignStatus.status, 'PENDING', 'la purga de A no escribe en el tenant B');
    assert.equal(foreignStatus.token_hash, invitationHashes.foreign);

    now += 1;
    const second = await service.purgeRetention(tenantId, actors.adminA.id, 'admin');
    assert.ok(second.purgedRosterPiiCount <= 100);
    assert.equal((await counts(batch)).rows, 0);
    assert.equal((await counts(batch)).receipts, 101);
    assert.equal((await counts(batch)).job.status, 'COMPLETED');

    now = Number(lease.leaseUntil) + 1;
    const last = await service.purgeRetention(tenantId, actors.adminA.id, 'admin');
    assert.equal(last.purgedRosterPiiCount, 2);
    const afterFence = await counts(active);
    assert.equal(afterFence.rows, 0);
    assert.equal(afterFence.receipts, 1, 'el recibo de la operación queda consultable');
    assert.equal(afterFence.job.status, 'EXPIRED');
    assert.equal(afterFence.job.lease_until, null);
    assert.equal(afterFence.job.lease_generation, lease.leaseGeneration + 1, 'el lease vencido se cerca antes de borrar PII');
    assert.equal(afterFence.job.failure_code, 'RETENTION_EXPIRED');
    const userCountAfter = await assertTenantContext(tenantId, async client => Number((await client.query(
      'SELECT count(*)::int AS n FROM users WHERE tenant_id=$1', [tenantId])).rows[0].n));
    assert.equal(userCountAfter, userCountBefore, 'la retención no elimina usuarios ni sus identidades');
    await assertTenantContext(tenantId, async client => {
      const audits = await client.query(`SELECT metadata::text AS metadata FROM audit_events
        WHERE tenant_id=$1 AND action='RETENTION_PURGE_EXECUTED' ORDER BY timestamp`, [tenantId]);
      assert.ok(audits.rowCount >= 3);
      assert.ok(audits.rows.every(row => !/@fixture\.test|token_hash|mt98-(?:active|exp|foreign)_inv/iu.test(row.metadata)),
        'la auditoría registra conteos sin PII ni hash de bearer');
    });
  });
  assert.equal(cleanup.schemaDropped, true);
  assert.equal(cleanup.deletedFixtureTenants, 2);
  for (const residual of Object.values(cleanup.residuals)) {
    for (const count of Object.values(residual)) assert.equal(Number(count), 0, 'el teardown elimina los tenants fixture');
  }
});
