import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { z } from 'zod';
import { withTenant } from '../db/tenant-context.js';

export const PedagogicalPolicySchema = z.object({
  profile: z.string().trim().min(1).max(64),
  publication: z.object({
    requireObservableCriterion: z.boolean(),
    requireObjectiveOrCompetencyAlignment: z.boolean(),
    requireApprovedInferredRelations: z.boolean()
  }).strict(),
  evaluation: z.object({
    rule: z.enum(['TEACHER_REVIEW','CRITERION_BASED','COMPETENCY_MASTERY']),
    masteryRequiresExplicitEvidence: z.boolean()
  }).strict(),
  drafts: z.object({ allowIncomplete: z.boolean() }).strict()
}).strict();

export type PedagogicalPolicy = z.infer<typeof PedagogicalPolicySchema>;
export interface PedagogicalPolicyScope { subjectId: string; offeringId: string | null; scopeResolution: 'LEGACY_TEMPLATE' | 'RESOLVED'; }

const scopeKey=(scope:PedagogicalPolicyScope)=>scope.offeringId?`OFFER:${scope.offeringId}`:`NULL:${scope.scopeResolution}`;
const conflict=(message:string,currentRevision?:number)=>Object.assign(new Error(message),{status:409,code:'CURRICULUM_REVISION_CONFLICT',currentRevision});

async function lockRevision(client:pg.PoolClient,tenantId:string,scope:PedagogicalPolicyScope,expectedRevision:number) {
  const key=scopeKey(scope),now=Date.now();
  await client.query(`INSERT INTO curriculum_revisions(tenant_id,subject_id,offering_scope_key,revision,updated_at)
    VALUES($1,$2,$3,0,$4) ON CONFLICT(tenant_id,subject_id,offering_scope_key) DO NOTHING`,[tenantId,scope.subjectId,key,now]);
  const current=Number((await client.query(`SELECT revision FROM curriculum_revisions
    WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 FOR UPDATE`,[tenantId,scope.subjectId,key])).rows[0]?.revision||0);
  if(current!==expectedRevision)throw conflict('El catálogo o la política cambió mientras editabas. Recarga antes de guardar.',current);
  return {key,current,now};
}

export class PedagogicalPolicyService {
  constructor(private readonly pool:pg.Pool) {}

  async get(tenantId:string,scope:PedagogicalPolicyScope) {
    return withTenant(this.pool,tenantId,async client=>{
      const key=scopeKey(scope);
      const revision=await client.query(`SELECT revision FROM curriculum_revisions WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[tenantId,scope.subjectId,key]);
      const versions=await client.query(`SELECT id,revision,policy,status,created_by_id AS "createdById",approved_by_id AS "approvedById",created_at AS "createdAt"
          FROM pedagogical_policy_versions WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3
          ORDER BY revision DESC LIMIT 50`,[tenantId,scope.subjectId,key]);
      return {revision:Number(revision.rows[0]?.revision||0),versions:versions.rows};
    });
  }

  async saveDraft(input:{tenantId:string;actorId:string;scope:PedagogicalPolicyScope;expectedRevision:number;policy:unknown}) {
    const parsed=PedagogicalPolicySchema.safeParse(input.policy);
    if(!parsed.success)throw Object.assign(new Error('La política pedagógica tiene campos o valores no admitidos.'),{status:422,code:'PEDAGOGICAL_POLICY_INVALID',issues:parsed.error.issues});
    return withTenant(this.pool,input.tenantId,async client=>{
      const locked=await lockRevision(client,input.tenantId,input.scope,input.expectedRevision);
      const revision=Number((await client.query(`SELECT COALESCE(MAX(revision),0)::int AS revision FROM pedagogical_policy_versions
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[input.tenantId,input.scope.subjectId,locked.key])).rows[0].revision)+1;
      const id=`pp_${randomUUID()}`;
      const row=(await client.query(`INSERT INTO pedagogical_policy_versions(tenant_id,id,subject_id,offering_scope_key,revision,policy,status,created_by_id,created_at)
        VALUES($1,$2,$3,$4,$5,$6::jsonb,'DRAFT',$7,$8)
        RETURNING id,revision,policy,status,created_by_id AS "createdById",approved_by_id AS "approvedById",created_at AS "createdAt"`,
        [input.tenantId,id,input.scope.subjectId,locked.key,revision,JSON.stringify(parsed.data),input.actorId,locked.now])).rows[0];
      const currentRevision=locked.current+1;
      await client.query(`UPDATE curriculum_revisions SET revision=$4,updated_by_id=$5,updated_at=$6
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[input.tenantId,input.scope.subjectId,locked.key,currentRevision,input.actorId,locked.now]);
      return {revision:currentRevision,policy:row};
    });
  }

  async publish(input:{tenantId:string;actorId:string;scope:PedagogicalPolicyScope;policyId:string;expectedRevision:number}) {
    return withTenant(this.pool,input.tenantId,async client=>{
      const locked=await lockRevision(client,input.tenantId,input.scope,input.expectedRevision);
      const selected=(await client.query(`SELECT id,status FROM pedagogical_policy_versions
        WHERE tenant_id=$1 AND id=$2 AND subject_id=$3 AND offering_scope_key=$4 FOR UPDATE`,
        [input.tenantId,input.policyId,input.scope.subjectId,locked.key])).rows[0];
      if(!selected)throw Object.assign(new Error('La versión de política no pertenece a esta materia y edición.'),{status:404,code:'NOT_FOUND'});
      if(selected.status!=='DRAFT')throw Object.assign(new Error('Sólo se puede aprobar una versión en borrador.'),{status:409,code:'PEDAGOGICAL_POLICY_STATE_INVALID'});
      await client.query(`UPDATE pedagogical_policy_versions SET status='RETIRED'
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND status='PUBLISHED'`,[input.tenantId,input.scope.subjectId,locked.key]);
      const row=(await client.query(`UPDATE pedagogical_policy_versions SET status='PUBLISHED',approved_by_id=$3
        WHERE tenant_id=$1 AND id=$2 RETURNING id,revision,policy,status,created_by_id AS "createdById",approved_by_id AS "approvedById",created_at AS "createdAt"`,
        [input.tenantId,input.policyId,input.actorId])).rows[0];
      const currentRevision=locked.current+1;
      await client.query(`UPDATE curriculum_revisions SET revision=$4,updated_by_id=$5,updated_at=$6
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3`,[input.tenantId,input.scope.subjectId,locked.key,currentRevision,input.actorId,locked.now]);
      return {revision:currentRevision,policy:row};
    });
  }
}
