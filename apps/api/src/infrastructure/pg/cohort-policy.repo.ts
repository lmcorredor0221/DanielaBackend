import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { CohortCalibrationPolicySchema, type CohortCalibrationPolicy, type CohortPolicySnapshot } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';
import { PgAuditRepository } from './audit.repo.js';

export class CohortPolicyRevisionConflict extends Error {
  readonly status = 409;
  readonly code = 'POLICY_REVISION_CONFLICT';
  constructor() { super('La política de cohortes cambió; recarga antes de guardar.'); }
}

export const DEFAULT_COHORT_POLICY: CohortCalibrationPolicy = CohortCalibrationPolicySchema.parse({
  schemaVersion: 1,
  calibrationEnabled: false,
  minCohortSize: 5,
  allowedModes: ['POSITIVE_DELTA', 'TARGET_MEAN'],
  allowDecreaseOnRevert: false,
  studentHistoryVisibility: 'OWN_SUMMARY',
  maxOperationSize: 1000
});

export class PgCohortPolicyRepository {
  private readonly audit: PgAuditRepository;
  constructor(private readonly pool: pg.Pool) { this.audit = new PgAuditRepository(pool); }

  static async latest(client: pg.PoolClient, tenantId: string): Promise<CohortPolicySnapshot> {
    const { rows } = await client.query(
      'SELECT id, revision, policy FROM cohort_policy_versions WHERE tenant_id=$1 ORDER BY revision DESC LIMIT 1',
      [tenantId]
    );
    if (!rows[0]) return { id: 'default', revision: 0, policy: DEFAULT_COHORT_POLICY };
    return {
      id: rows[0].id,
      revision: Number(rows[0].revision),
      policy: CohortCalibrationPolicySchema.parse(rows[0].policy)
    };
  }

  latest(tenantId: string): Promise<CohortPolicySnapshot> {
    return withTenant(this.pool, tenantId, client => PgCohortPolicyRepository.latest(client, tenantId));
  }

  async append(input: {
    tenantId: string;
    actorId: string;
    actorRole: 'admin';
    expectedRevision: number;
    policy: unknown;
    correlationId: string;
  }): Promise<CohortPolicySnapshot> {
    const policy = CohortCalibrationPolicySchema.parse(input.policy);
    return withTenant(this.pool, input.tenantId, async client => {
      // Serialize first-write and subsequent revisions per tenant, without global locks.
      const tenant = await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE', [input.tenantId]);
      if (!tenant.rows[0]) throw Object.assign(new Error('Institución no encontrada.'), { status: 404, code: 'TENANT_NOT_FOUND' });
      const previous = await PgCohortPolicyRepository.latest(client, input.tenantId);
      if (previous.revision !== input.expectedRevision) throw new CohortPolicyRevisionConflict();

      const snapshot = { id: `cp_${randomUUID()}`, revision: previous.revision + 1, policy };
      const createdAt = Date.now();
      await client.query(
        'INSERT INTO cohort_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at) VALUES($1,$2,$3,$4,$5,$6)',
        [input.tenantId, snapshot.id, snapshot.revision, JSON.stringify(policy), input.actorId, createdAt]
      );
      await this.audit.appendWithinTransaction(client, {
        id: `aud_${randomUUID()}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        actorRole: input.actorRole,
        action: 'COHORT_POLICY_UPDATED',
        entity: 'cohort_policy',
        entityId: snapshot.id,
        correlationId: input.correlationId,
        timestamp: createdAt,
        metadata: { revision: snapshot.revision, calibrationEnabled: policy.calibrationEnabled }
      });
      return snapshot;
    });
  }
}
