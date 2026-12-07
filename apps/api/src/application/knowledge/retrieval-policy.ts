import type pg from 'pg';
import { z } from 'zod';
import { withTenant } from '../../db/tenant-context.js';
export const RetrievalPolicySchema=z.object({
  strategy:z.enum(['LEXICAL_V1','HYBRID_V1']).default('LEXICAL_V1'),
  autoIndex:z.boolean().default(false), candidates:z.number().int().min(5).max(50).default(20),
  maxChunks:z.number().int().min(1).max(6).default(3), contextTokens:z.number().int().min(300).max(3000).default(1800),
  deadlineMs:z.number().int().min(250).max(2000).default(1800),
  minimumSimilarity:z.number().min(0.7).max(0.99).default(0.80),
  purposes:z.array(z.enum(['TUTOR','EVALUATION','AUTHORING'])).max(3).default(['TUTOR','EVALUATION','AUTHORING'])
}).strict();
export type RetrievalPolicy=z.infer<typeof RetrievalPolicySchema>;
export type RetrievalPurpose='TUTOR'|'EVALUATION'|'AUTHORING';
export class RetrievalPolicyService {
  constructor(private pool:pg.Pool){}
  async get(tenantId:string,subjectId:string,offeringId?:string){return withTenant(this.pool,tenantId,async c=>{
    const r=offeringId
      ?(await c.query(`SELECT * FROM knowledge_retrieval_policies WHERE tenant_id=$1 AND (
          (offering_id=$3 AND offering_subject_id=$2) OR (offering_id IS NULL AND scope_id IN ($2,'*')))
          ORDER BY (offering_id=$3) DESC NULLS LAST,(scope_id=$2) DESC LIMIT 1`,[tenantId,subjectId,offeringId])).rows[0]
      :(await c.query(`SELECT * FROM knowledge_retrieval_policies WHERE tenant_id=$1 AND offering_id IS NULL AND scope_id IN ($2,'*')
          ORDER BY (scope_id=$2) DESC LIMIT 1`,[tenantId,subjectId])).rows[0];
    return {policy:RetrievalPolicySchema.parse(r?.policy||{}),revision:offeringId?(r?.offering_id===offeringId?Number(r.revision):0):Number(r?.revision||0),
      activatedAt:Number(r?.activated_at||0),scope:r?.scope_id||'*',inheritedFrom:offeringId&&r?.offering_id!==offeringId?(r?.scope_id||'*'):undefined,offeringId:offeringId||null};
  });}
  async save(tenantId:string,subjectId:string,actorId:string,revision:number,input:unknown,offeringId?:string){
    const policy=RetrievalPolicySchema.parse(input);
    return withTenant(this.pool,tenantId,async c=>{
      if(offeringId){
        const offering=(await c.query('SELECT id FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[tenantId,subjectId,offeringId])).rows[0];
        if(!offering)throw Object.assign(new Error('La edición académica no pertenece a esta materia o institución.'),{status:404,code:'ACADEMIC_CONTEXT_NOT_FOUND'});
      }
      if(policy.strategy==='HYBRID_V1'||policy.autoIndex){const available=(await c.query("SELECT to_regclass('knowledge_embedding_vectors') IS NOT NULL AS ready")).rows[0]?.ready;
        if(!available)throw Object.assign(new Error('Instala el índice vectorial antes de activar la búsqueda semántica.'),{status:409,code:'VECTOR_NOT_INSTALLED'});}
      const scopeId=offeringId?`OFFER:${offeringId}`:subjectId;
      const r=(await c.query(`INSERT INTO knowledge_retrieval_policies(tenant_id,scope_id,offering_id,offering_subject_id,revision,policy,activated_at,updated_by)
        SELECT $1,$2,$3,$4,1,$5,$6,$7 WHERE $8=0 ON CONFLICT DO NOTHING RETURNING *`,
        [tenantId,scopeId,offeringId||null,offeringId?subjectId:null,policy,Date.now(),actorId,revision])).rows[0]||
        (await c.query(`UPDATE knowledge_retrieval_policies SET activated_at=CASE WHEN policy->>'strategy' IS DISTINCT FROM $5::jsonb->>'strategy' THEN $7 ELSE activated_at END,
          policy=$5,revision=revision+1,updated_by=$6 WHERE tenant_id=$1 AND scope_id=$2 AND revision=$3
          AND offering_id IS NOT DISTINCT FROM $4 RETURNING *`,[tenantId,scopeId,revision,offeringId||null,policy,actorId,Date.now()])).rows[0];
      if(!r)throw Object.assign(new Error('La política cambió. Recarga antes de guardar.'),{status:409,code:'RETRIEVAL_POLICY_CONFLICT'});
      return {policy,revision:r.revision,activatedAt:Number(r.activated_at),scope:r.scope_id,offeringId:r.offering_id||null};
    });
  }
  async resolve(tenantId:string,subjectId:string,sessionKey:string|undefined,purpose:RetrievalPurpose,offeringId?:string){
    const current=await this.get(tenantId,subjectId,offeringId);
    if(purpose==='AUTHORING')return current.policy.purposes.includes(purpose)?current.policy:RetrievalPolicySchema.parse({});
    // No identity means no new-session opt-in. Old published payloads stay immutable.
    if(!sessionKey)return RetrievalPolicySchema.parse({});
    return withTenant(this.pool,tenantId,async c=>{
      if(offeringId&&!(await c.query('SELECT 1 FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[tenantId,subjectId,offeringId])).rowCount)
        throw Object.assign(new Error('La sesión de recuperación no corresponde a una edición académica autorizada.'),{status:409,code:'RETRIEVAL_SCOPE_MISMATCH'});
      const prior=(await c.query('SELECT policy,subject_id,offering_id FROM knowledge_retrieval_sessions WHERE tenant_id=$1 AND session_key=$2',[tenantId,sessionKey])).rows[0];
      if(prior){if(prior.subject_id!==subjectId||(prior.offering_id||null)!==(offeringId||null))throw Object.assign(new Error('La sesión ya tiene una política fijada para otro alcance académico.'),{status:409,code:'RETRIEVAL_SCOPE_MISMATCH'});const p=RetrievalPolicySchema.parse(prior.policy);return p.purposes.includes(purpose)?p:RetrievalPolicySchema.parse({});}
      const created=(await c.query(`SELECT started_at AS created_at FROM learning_sessions WHERE tenant_id=$1 AND id=$2
        UNION ALL SELECT created_at FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2
        UNION ALL SELECT created_at FROM subject_tutor_conversations WHERE tenant_id=$1 AND id=$2 AND subject_id=$3
        UNION ALL SELECT created_at FROM subject_tutor_previews WHERE tenant_id=$1 AND id=$2 AND subject_id=$3
        UNION ALL SELECT created_at FROM remediation_plans WHERE tenant_id=$1 AND ('rem_ses_'||id)=$2 AND subject_id=$3 LIMIT 1`,[tenantId,sessionKey,subjectId])).rows[0];
      const policy=created&&Number(created.created_at)>=current.activatedAt?current.policy:RetrievalPolicySchema.parse({});
      if(created)await c.query(`INSERT INTO knowledge_retrieval_sessions(tenant_id,session_key,subject_id,policy,policy_revision,created_at,offering_id)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,[tenantId,sessionKey,subjectId,policy,current.revision,Date.now(),offeringId||null]);
      const frozen=created?(await c.query('SELECT policy,offering_id FROM knowledge_retrieval_sessions WHERE tenant_id=$1 AND session_key=$2 AND subject_id=$3',[tenantId,sessionKey,subjectId])).rows[0]:null;
      if(frozen&&(frozen.offering_id||null)!==(offeringId||null))throw Object.assign(new Error('La sesión quedó fijada a otro alcance académico.'),{status:409,code:'RETRIEVAL_SCOPE_MISMATCH'});
      const pinned=frozen?.policy||policy;
      const effective=RetrievalPolicySchema.parse(pinned);return effective.purposes.includes(purpose)?effective:RetrievalPolicySchema.parse({});
    });
  }
}
