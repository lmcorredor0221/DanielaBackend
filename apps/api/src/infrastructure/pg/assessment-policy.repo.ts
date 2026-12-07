import type pg from 'pg';
import { randomUUID } from 'node:crypto';
import { AssessmentPolicySchema, type AssessmentPolicy, type AssessmentPolicySnapshot } from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';

export class PolicyRevisionConflict extends Error {
  readonly status=409;
  readonly code='POLICY_REVISION_CONFLICT';
  constructor() { super('La política cambió; recarga antes de guardar.'); }
}
export class PgAssessmentPolicyRepository {
  constructor(private readonly pool: pg.Pool) {}
  static async latest(client:pg.PoolClient,tenantId:string):Promise<AssessmentPolicySnapshot|null> {
    const {rows}=await client.query('SELECT id,revision,policy FROM assessment_policy_versions WHERE tenant_id=$1 ORDER BY revision DESC LIMIT 1',[tenantId]);
    if (!rows[0]) return null;
    return {id:rows[0].id,revision:Number(rows[0].revision),policy:AssessmentPolicySchema.parse(rows[0].policy)};
  }
  latest(tenantId:string) { return withTenant(this.pool,tenantId,client=>PgAssessmentPolicyRepository.latest(client,tenantId)); }
  async append(tenantId:string,actorId:string,expectedRevision:number,policy:AssessmentPolicy):Promise<AssessmentPolicySnapshot> {
    const validated=AssessmentPolicySchema.parse(policy);
    return withTenant(this.pool,tenantId,async client=>{
      // A tenant row serializes the first policy too, without a global advisory lock.
      await client.query('SELECT id FROM tenants WHERE id=$1 FOR UPDATE',[tenantId]);
      const previous=await PgAssessmentPolicyRepository.latest(client,tenantId);
      if ((previous?.revision??0)!==expectedRevision) throw new PolicyRevisionConflict();
      const result={id:`ap_${randomUUID()}`,revision:expectedRevision+1,policy:validated};
      await client.query('INSERT INTO assessment_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at) VALUES($1,$2,$3,$4,$5,$6)',
        [tenantId,result.id,result.revision,JSON.stringify(validated),actorId,Date.now()]);
      return result;
    });
  }
}
