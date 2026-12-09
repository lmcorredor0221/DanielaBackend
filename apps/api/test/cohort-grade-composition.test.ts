import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';
import {
  composePublishedGrade,
  resolveNonCalibrationPublishedScore
} from '../dist/application/evaluation/published-grade-composition.js';

test('GC04: composition uses the current non-calibration score, nets active increments and caps at the official scale', () => {
  const legacy = composePublishedGrade({
    nonCalibrationPublishedScore: '3.3333',
    nonCalibrationSourceRevision: 'legacy-current-grade:r4',
    activeCalibrationIncrements: [],
    decimals: 1
  });
  assert.equal(legacy.nonCalibrationPublishedScore, '3.3333');
  assert.equal(legacy.effectivePublishedScore, '3.3333');

  const calibrated = composePublishedGrade({
    nonCalibrationPublishedScore: '4.2',
    nonCalibrationSourceRevision: 'evaluation:fixture:review:2',
    activeCalibrationIncrements: [
      { calibrationId: 'cal_b', appliedDelta: '0.8' },
      { calibrationId: 'cal_a', appliedDelta: '0.5' }
    ],
    decimals: 1
  });
  assert.deepEqual(calibrated.activeCalibrationIncrements.map(item => item.calibrationId), ['cal_a', 'cal_b']);
  assert.equal(calibrated.effectivePublishedScore, '5');
  assert.equal(resolveNonCalibrationPublishedScore({ compositionVersion: calibrated.compositionVersion,
    nonCalibrationPublishedScore: calibrated.nonCalibrationPublishedScore,
    nonCalibrationSourceRevision: calibrated.nonCalibrationSourceRevision,
    activeCalibrationIncrements: calibrated.activeCalibrationIncrements,
    effectivePublishedScore: calibrated.effectivePublishedScore }, '5'), '4.2');
  assert.equal(resolveNonCalibrationPublishedScore({ kind: 'LEGACY_RECOVERY_REVISION' }, '4.1234'), '4.1234');
});

test('GC04: ambiguous snapshots and invalid calibration ledgers fail closed', () => {
  assert.throws(() => composePublishedGrade({
    nonCalibrationPublishedScore: 3,
    nonCalibrationSourceRevision: '',
    activeCalibrationIncrements: [],
    decimals: 1
  }), error => (error as any).code === 'COMPOSITION_RECONCILIATION_REQUIRED');
  assert.throws(() => resolveNonCalibrationPublishedScore({ compositionVersion: 'future-version' }, '4'),
    error => (error as any).code === 'COMPOSITION_RECONCILIATION_REQUIRED');
  assert.throws(() => composePublishedGrade({
    nonCalibrationPublishedScore: 3,
    nonCalibrationSourceRevision: 'review:1',
    activeCalibrationIncrements: [{ calibrationId: 'cal_a', appliedDelta: '-0.2' }],
    decimals: 1
  }), error => (error as any).code === 'COMPOSITION_RECONCILIATION_REQUIRED');
});

test('GC04: withTenant keeps READ COMMITTED by default and SERIALIZABLE rolls back tenant-scoped writes', { timeout: 180000 }, async () => {
  assert.ok(process.env.TEST_DATABASE_URL, 'TEST_DATABASE_URL is required');
  await withTestDb(async pool => {
    await pool.query(`CREATE TABLE cohort_composition_tx_probe (
      tenant_id VARCHAR(64) NOT NULL,
      id VARCHAR(64) NOT NULL,
      PRIMARY KEY (tenant_id,id)
    )`);
    await pool.query('ALTER TABLE cohort_composition_tx_probe ENABLE ROW LEVEL SECURITY');
    await pool.query('ALTER TABLE cohort_composition_tx_probe FORCE ROW LEVEL SECURITY');
    await pool.query(`CREATE POLICY tenant_isolation ON cohort_composition_tx_probe
      USING (tenant_id=current_setting('app.tenant_id',true))
      WITH CHECK (tenant_id=current_setting('app.tenant_id',true))`);
    await pool.query('GRANT SELECT,INSERT ON cohort_composition_tx_probe TO app_rw');
    const tenantId = `gc04_${Date.now()}`;

    const defaultIsolation = await withTenant(pool, tenantId, async client =>
      (await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation);
    assert.equal(defaultIsolation, 'read committed');

    await assert.rejects(() => withTenant(pool, tenantId, async client => {
      assert.equal((await client.query('SHOW transaction_isolation')).rows[0].transaction_isolation, 'serializable');
      assert.equal((await client.query("SELECT current_setting('app.tenant_id') AS tenant_id")).rows[0].tenant_id, tenantId);
      await client.query('INSERT INTO cohort_composition_tx_probe(tenant_id,id) VALUES($1,$2)', [tenantId, 'rolled_back']);
      throw new Error('injected rollback');
    }, { isolationLevel: 'SERIALIZABLE' }), /injected rollback/);
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM cohort_composition_tx_probe WHERE tenant_id=$1', [tenantId])).rows[0].count, 0);

    await withTenant(pool, tenantId, client => client.query(
      'INSERT INTO cohort_composition_tx_probe(tenant_id,id) VALUES($1,$2)', [tenantId, 'committed']
    ).then(() => undefined), { isolationLevel: 'SERIALIZABLE' });
    assert.equal((await pool.query('SELECT count(*)::int AS count FROM cohort_composition_tx_probe WHERE tenant_id=$1', [tenantId])).rows[0].count, 1);
  });
});
