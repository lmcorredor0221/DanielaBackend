import type pg from 'pg';
import { randomUUID, createHash } from 'node:crypto';
import {canonicalAuthoringJson} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export interface AuthoringOperationRecord {
  id: string;
  tenantId: string;
  teacherId: string;
  draftId: string;
  baseRevision: number;
  scope: string;
  targetPhaseIndex?: number | null;
  lockedFields: string[];
  requestHash: string;
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  model?: string | null;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number;
  costUsd: number;
  usageStatus?: 'KNOWN' | 'PARTIAL' | 'UNKNOWN' | 'NONE';
  usageSource?: 'PROVIDER_REPORTED' | 'FIXTURE' | 'ESTIMATED' | 'MIXED' | 'UNKNOWN' | 'NONE' | 'LOCAL';
  durationMs: number;
  repaired: boolean;
  candidate?: any;
  diff?: any;
  errorMessage?: string | null;
  stage?: string;
  progress?: any;
  appliedRevision?: number | null;
  appliedAt?: number | null;
  idempotencyKey?: string | null;
  /** Internal worker fencing token; never serialized by API routes. */
  workerClaimToken?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A provider response receipt is resumable only when it is complete and bound to this operation. */
export function isRecoverableAuthoringResponseReceipt(key:string,receipt:any,operation:Pick<AuthoringOperationRecord,
  'id'|'tenantId'|'draftId'|'baseRevision'|'requestHash'|'model'>):boolean{
  if(!/^responseReceipt_[a-f0-9]{40}$/.test(key)||!receipt||typeof receipt!=='object'||receipt.version!==1||
    receipt.tenantId!==operation.tenantId||receipt.draftId!==operation.draftId||receipt.operationId!==operation.id||
    Number(receipt.sourceRevision)!==Number(operation.baseRevision)||receipt.operationRequestHash!==operation.requestHash||
    !/^[a-f0-9]{64}$/.test(String(receipt.dispatchKey||''))||!/^.+$/.test(String(receipt.providerRequestId||''))||
    key!==`responseReceipt_${createHash('sha256').update(String(receipt.providerRequestId)).digest('hex').slice(0,40)}`||
    !/^[a-f0-9]{64}$/.test(String(receipt.providerRequestHash||''))||
    !(receipt.leaseToken===null||typeof receipt.leaseToken==='string')||!Number.isFinite(receipt.receivedAt)||
    !/^[a-f0-9]{64}$/.test(String(receipt.receiptHash||'')))return false;
  const capture=receipt.capture,response=capture?.response,usage=response?.usage,metadata=response?.modelMetadata;
  if(!capture||typeof capture!=='object'||typeof capture.simulated!=='boolean'||!Number.isInteger(capture.attemptCount)||capture.attemptCount<1||
    response?.status!=='COMPLETED'||response.requestId!==receipt.providerRequestId||!Object.prototype.hasOwnProperty.call(response,'output')||
    !metadata||typeof metadata.provider!=='string'||typeof metadata.model!=='string'||
    operation.model&&metadata.model!==operation.model||!usage||
    !Number.isInteger(usage.inputTokens)||usage.inputTokens<0||!Number.isInteger(usage.outputTokens)||usage.outputTokens<0||
    !Number.isInteger(usage.cachedTokens)||usage.cachedTokens<0||!Number.isFinite(usage.estimatedCostUsd)||usage.estimatedCostUsd<0)return false;
  const payload={version:receipt.version,tenantId:receipt.tenantId,draftId:receipt.draftId,operationId:receipt.operationId,
    sourceRevision:receipt.sourceRevision,operationRequestHash:receipt.operationRequestHash,dispatchKey:receipt.dispatchKey,
    providerRequestId:receipt.providerRequestId,providerRequestHash:receipt.providerRequestHash,leaseToken:receipt.leaseToken,capture:receipt.capture};
  const expected=createHash('sha256').update(canonicalAuthoringJson(JSON.parse(JSON.stringify(payload)))).digest('hex');
  return expected===receipt.receiptHash;
}

export class PgAuthoringOperationRepository {
  constructor(private readonly pool: pg.Pool) {}

  async create(op: AuthoringOperationRecord): Promise<void> {
    await withTenant(this.pool, op.tenantId, async (client) => {
      await client.query(
        `INSERT INTO authoring_operations (
          id, tenant_id, teacher_id, draft_id, base_revision, scope,
          target_phase_index, locked_fields, request_hash, status, model,
          prompt_tokens, completion_tokens, cached_tokens, cost_usd,
          duration_ms, repaired, candidate, diff, error_message, created_at, updated_at,
          usage_status, usage_source, stage, progress
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26::jsonb
        )`,
        [
          op.id, op.tenantId, op.teacherId, op.draftId, op.baseRevision, op.scope,
          op.targetPhaseIndex ?? null, JSON.stringify(op.lockedFields || []), op.requestHash, op.status, op.model ?? null,
          op.promptTokens || 0, op.completionTokens || 0, op.cachedTokens || 0, op.costUsd || 0,
          op.durationMs || 0, op.repaired || false, op.candidate ? JSON.stringify(op.candidate) : null,
          op.diff ? JSON.stringify(op.diff) : null, op.errorMessage ?? null, op.createdAt, op.updatedAt,
          op.usageStatus || 'UNKNOWN', op.usageSource || 'UNKNOWN', op.stage || op.status,
          JSON.stringify(op.progress || {})
        ]
      );
    });
  }

  /** Atomically claims one generation for a request hash; concurrent callers reuse its row. */
  async createIfAbsent(op: AuthoringOperationRecord): Promise<{ created: boolean; operation: AuthoringOperationRecord }> {
    return withTenant(this.pool, op.tenantId, async (client) => {
      const inserted = await client.query(
        `INSERT INTO authoring_operations (
          id, tenant_id, teacher_id, draft_id, base_revision, scope,
          target_phase_index, locked_fields, request_hash, status, model,
          prompt_tokens, completion_tokens, cached_tokens, cost_usd,
          duration_ms, repaired, candidate, diff, error_message, created_at, updated_at,
          usage_status, usage_source
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          $7, $8, $9, $10, $11,
          $12, $13, $14, $15,
          $16, $17, $18, $19, $20, $21, $22, $23, $24
        ) ON CONFLICT DO NOTHING
        RETURNING *`,
        this.values(op)
      );
      if (inserted.rows[0]) {
        return { created: true, operation: this.mapRow(inserted.rows[0]) };
      }

      const existing = await client.query(
        `SELECT * FROM authoring_operations
         WHERE tenant_id = $1 AND draft_id = $2 AND base_revision = $3 AND request_hash = $4
           AND status IN ('PENDING','COMPLETED')
           AND (status <> 'COMPLETED' OR progress->'candidateDisposition'->>'decision' IS DISTINCT FROM 'DISCARDED')
         ORDER BY created_at DESC LIMIT 1`,
        [op.tenantId, op.draftId, op.baseRevision, op.requestHash]
      );
      if (!existing.rows[0]) throw new Error('Conflicting authoring operation was not visible after idempotent insert.');
      return { created: false, operation: this.mapRow(existing.rows[0]) };
    });
  }

  /** Creates the operation, immutable request snapshot and outbox event atomically. */
  async createQueuedIfAbsent(op: AuthoringOperationRecord, snapshot: unknown, idempotencyKey?: string): Promise<{ created: boolean; operation: AuthoringOperationRecord }> {
    return withTenant(this.pool, op.tenantId, async client => {
      if (idempotencyKey) {
        const byKey = await client.query(
          `SELECT * FROM authoring_operations WHERE tenant_id=$1 AND teacher_id=$2 AND idempotency_key=$3 LIMIT 1`,
          [op.tenantId, op.teacherId, idempotencyKey]
        );
        if (byKey.rows[0]) {
          const previous = this.mapRow(byKey.rows[0]);
          if (previous.draftId !== op.draftId || previous.requestHash !== op.requestHash) {
            throw Object.assign(new Error('La clave de operación ya se utilizó con otro borrador o contenido.'), { status: 409, code: 'OPERATION_KEY_CONTEXT_MISMATCH' });
          }
          return { created: false, operation: previous };
        }
      }
      const inserted = await client.query(
        `INSERT INTO authoring_operations (
          id, tenant_id, teacher_id, draft_id, base_revision, scope, target_phase_index,
          locked_fields, request_hash, status, model, created_at, updated_at, usage_status,
          usage_source, stage, progress, request_snapshot, heartbeat_at, idempotency_key
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'PENDING',$10,$11,$11,'UNKNOWN','UNKNOWN','QUEUED',
          '{"completedItems":0}'::jsonb,$12::jsonb,$11,$13)
        ON CONFLICT DO NOTHING RETURNING *`,
        [op.id, op.tenantId, op.teacherId, op.draftId, op.baseRevision, op.scope, op.targetPhaseIndex ?? null,
          JSON.stringify(op.lockedFields || []), op.requestHash, op.model ?? null, op.createdAt, JSON.stringify(snapshot), idempotencyKey || null]
      );
      if (!inserted.rows[0]) {
        const existing = await client.query(
          `SELECT * FROM authoring_operations WHERE tenant_id=$1 AND draft_id=$2 AND base_revision=$3 AND request_hash=$4
             AND status IN ('PENDING','COMPLETED')
             AND (status <> 'COMPLETED' OR progress->'candidateDisposition'->>'decision' IS DISTINCT FROM 'DISCARDED')
           LIMIT 1`,
          [op.tenantId, op.draftId, op.baseRevision, op.requestHash]
        );
        if (!existing.rows[0]) throw new Error('Conflicting queued authoring operation was not visible.');
        return { created: false, operation: this.mapRow(existing.rows[0]) };
      }
      const eventId = `evt_${op.id}`;
      await client.query(
        `INSERT INTO outbox_events (id,tenant_id,event_type,payload,status,created_at,retry_count)
         VALUES ($1,$2,'authoring_generation',$3::jsonb,'PENDING',$4,0)`,
        [eventId, op.tenantId, JSON.stringify({ tenantId:op.tenantId, operationId: op.id }), op.createdAt]
      );
      return { created: true, operation: this.mapRow(inserted.rows[0]) };
    });
  }

  async getRequestSnapshot(tenantId: string, id: string): Promise<any | null> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query('SELECT request_snapshot FROM authoring_operations WHERE tenant_id=$1 AND id=$2', [tenantId, id]);
      const value = result.rows[0]?.request_snapshot;
      return typeof value === 'string' ? JSON.parse(value) : value || null;
    });
  }

  async getCheckpoints(tenantId:string,id:string):Promise<Record<string,any>>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query('SELECT checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,id]);
      const value=result.rows[0]?.checkpoints;return typeof value==='string'?JSON.parse(value):value||{};
    });
  }

  async updateProgress(tenantId: string, id: string, stage: string, progress: any, checkpoints?: any, claimToken?:string): Promise<boolean> {
    return withTenant(this.pool, tenantId, async client => {
      const result = await client.query(
        `UPDATE authoring_operations SET stage=$3, progress=$4::jsonb,
          checkpoints=CASE WHEN $5::jsonb IS NULL THEN checkpoints ELSE checkpoints || $5::jsonb END,
          heartbeat_at=$6, updated_at=$6,
          lease_until=CASE WHEN $7::text IS NULL THEN lease_until ELSE $6::bigint+180000::bigint END
         WHERE tenant_id=$1 AND id=$2 AND status='PENDING' AND ($7::text IS NULL OR lease_token=$7)`,
        [tenantId, id, stage, JSON.stringify(progress || {}), checkpoints == null ? null : JSON.stringify(checkpoints), Date.now(),claimToken||null]
      );
      return (result.rowCount || 0) > 0;
    });
  }

  async findLatestRecoverable(tenantId:string,draftId:string,teacherId:string,revision:number):Promise<AuthoringOperationRecord|null>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`SELECT * FROM authoring_operations
        WHERE tenant_id=$1 AND draft_id=$2 AND teacher_id=$3 AND base_revision=$4
          AND (status IN ('PENDING','COMPLETED') OR (status='FAILED' AND checkpoints <> '{}'::jsonb))
        ORDER BY updated_at DESC LIMIT 1`,[tenantId,draftId,teacherId,revision]);
      return result.rows[0]?this.mapRow(result.rows[0]):null;
    });
  }

  async listByDraft(tenantId:string,draftId:string,teacherId:string|null,options:{revision?:number;before?:{createdAt:number;id:string};limit:number}):Promise<AuthoringOperationRecord[]>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`SELECT * FROM authoring_operations
        WHERE tenant_id=$1 AND draft_id=$2 AND ($3::text IS NULL OR teacher_id=$3)
          AND ($4::int IS NULL OR base_revision=$4)
          AND ($5::bigint IS NULL OR (created_at,id)<($5::bigint,$6::text))
        ORDER BY created_at DESC,id DESC LIMIT $7`,
        [tenantId,draftId,teacherId,options.revision??null,options.before?.createdAt??null,options.before?.id??null,options.limit+1]);
      return result.rows.map(row=>this.mapRow(row));
    });
  }

  /** Requeues the same failed operation only when its durable checkpoints are usable. */
  async requeueFailedWithCheckpoints(tenantId:string,id:string,designRecovery?:{artifactHash:string;expectedRevision:number;sequence:number},humanAcceptance?:{expectedRevision:number;decision:any},questionCorrection?:{expectedRevision:number;beforeHash:string;next:any;decision:any;legacyCheckpointsHash?:string},designEdit?:{expectedRevision:number;beforeHash:string;next:any},manualQuestionRegeneration?:{expectedRevision:number;beforeHash:string;next:any;decision:any;invalidationKeys:string[]},manualComponentRegeneration?:{expectedRevision:number;beforeHash:string;next:any;decision:any;invalidationKeys:string[]},manualPhaseRegeneration?:{expectedRevision:number;beforeHash:string;next:any;decision:any;invalidationKeys:string[]},relationRecovery?:{expectedRevision:number;beforeHash:string;next:any}):Promise<AuthoringOperationRecord|null>{
    return withTenant(this.pool,tenantId,async client=>{
      const selected=await client.query(`SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE`,[tenantId,id]);
      if(!selected.rows[0])return null;
      const current=this.mapRow(selected.rows[0]);
      if(current.status!=='FAILED')return current;
      if(current.candidate)throw Object.assign(new Error('La operación conserva un candidato; revísalo antes de iniciar otra generación.'),{status:409,code:'AUTHORING_CANDIDATE_SAVED'});
      const raw=selected.rows[0].checkpoints;
      const checkpoints=typeof raw==='string'?JSON.parse(raw):raw||{};
      if(relationRecovery){
        const draft=await client.query('SELECT version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        const beforeHash=createHash('sha256').update(canonicalAuthoringJson(checkpoints)).digest('hex');
        if(current.progress?.errorCode!=='AUTHORING_PROMPT_CONTEXT_EXCEEDED'||checkpoints.relationRecovery||
          beforeHash!==relationRecovery.beforeHash||current.baseRevision!==relationRecovery.expectedRevision||
          Number(draft.rows[0]?.version)!==current.baseRevision)
          throw Object.assign(new Error('La propuesta o su revisión cambió. Vuelve a consultar el borrador.'),{status:409,code:'AUTHORING_RESUME_NOT_AVAILABLE'});
        checkpoints.relationRecovery=relationRecovery.next;
      }
      if(designEdit){
        const draft=await client.query('SELECT version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        if(Number(draft.rows[0]?.version)!==designEdit.expectedRevision||current.baseRevision!==designEdit.expectedRevision||checkpoints.designEdit?.artifactHash!==designEdit.beforeHash)
          throw Object.assign(new Error('El diseño cambió antes de continuar.'),{status:409,code:'AUTHORING_DESIGN_EDIT_STALE'});
        checkpoints.designEdit=designEdit.next;
        checkpoints.designRecoverySequence=Number(checkpoints.designRecoverySequence||0)+1;
      }
      if(questionCorrection){
        const {expectedRevision,beforeHash,next,decision}=questionCorrection;
        const draft=await client.query('SELECT version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        const sameSource=questionCorrection.legacyCheckpointsHash
          ?!checkpoints.questionRecovery&&createHash('sha256').update(canonicalAuthoringJson(checkpoints)).digest('hex')===questionCorrection.legacyCheckpointsHash
          :checkpoints.questionRecovery?.artifactHash===beforeHash;
        if(Number(draft.rows[0]?.version)!==expectedRevision||current.baseRevision!==expectedRevision||!sameSource)
          throw Object.assign(new Error('La pregunta cambió antes de guardar la corrección.'),{status:409,code:'AUTHORING_QUESTION_RECOVERY_STALE'});
        checkpoints.questionDecisions=[...(checkpoints.questionDecisions||[]),decision];
        checkpoints.questionRecovery=next;
        if(!next.canContinue){
          const progress={...current.progress,errorCode:next.errorCode,issues:next.issues,resumeAvailable:false,
            message:'Corrección y motivo guardados. Quedan datos por completar o revisar; no se hicieron nuevas llamadas.'};
          const updated=await client.query(`UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,updated_at=$5,error_message=$6 WHERE tenant_id=$1 AND id=$2 AND status='FAILED' RETURNING *`,
            [tenantId,id,JSON.stringify(checkpoints),JSON.stringify(progress),Date.now(),progress.message]);
          return updated.rows[0]?this.mapRow(updated.rows[0]):null;
        }
        checkpoints.questionCorrections={...(checkpoints.questionCorrections||{}),[next.value.unit]:next};
        checkpoints[`manualHistory_${decision.decisionId}`]=checkpoints[`components_${next.value.unit}_completed`]||null;
      }
      if(manualQuestionRegeneration){
        const {expectedRevision,beforeHash,next,decision,invalidationKeys}=manualQuestionRegeneration;
        const draft=await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        const source=checkpoints.manualReviewArtifact;
        const expectedReviewKey=`reviewUnit_${createHash('sha256').update(String(next.target?.itemId||'')).digest('hex').slice(0,40)}`;
        const expectedKeys=[`stage_COHERENCE_REVIEW_${String(next.reviewUnit||'')}`,expectedReviewKey].sort();
        if(Number(draft.rows[0]?.version)!==expectedRevision||draft.rows[0]?.status==='PUBLISHED'||current.baseRevision!==expectedRevision||
          current.stage!=='COHERENCE_REVIEW'||!['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(current.progress?.errorCode)||
          source?.artifactHash!==beforeHash||source?.unit!==next.reviewUnit||source?.artifact?.removedFromActiveDraft===true||source?.artifact?.item?.id!==next.target?.itemId||
          next.sourceArtifactHash!==beforeHash||!Array.isArray(invalidationKeys)||JSON.stringify([...invalidationKeys].sort())!==JSON.stringify(expectedKeys))
          throw Object.assign(new Error('La pregunta o el destino cambió antes de iniciar la regeneración.'),{status:409,code:'AUTHORING_MANUAL_REGENERATION_STALE'});
        const prior=checkpoints.manualQuestionRegeneration;
        if(prior)checkpoints.manualQuestionRegenerationHistory=[...(checkpoints.manualQuestionRegenerationHistory||[]),prior];
        const priorComponent=checkpoints.manualComponentRegeneration;
        if(priorComponent)checkpoints.manualComponentRegenerationHistory=[...(checkpoints.manualComponentRegenerationHistory||[]),priorComponent];
        delete checkpoints.manualComponentRegeneration;
        checkpoints.manualQuestionRegenerationDecisions=[...(checkpoints.manualQuestionRegenerationDecisions||[]),decision];
        checkpoints.manualQuestionRegeneration=next;
        for(const key of invalidationKeys){
          const saved=checkpoints[key];
          if(!saved)continue;
          if(key.startsWith('stage_COHERENCE_REVIEW_')){
            checkpoints[`${key}_manual_regen_${next.sequence}`]=saved;
            const retryKey=`retry_${key}`;checkpoints[retryKey]=Number(checkpoints[retryKey]||0)+1;
          }
          else checkpoints[`manualRegenerationReviewHistory_${next.sequence}`]=saved;
          delete checkpoints[key];
        }
      }
      if(manualComponentRegeneration){
        const {expectedRevision,beforeHash,next,decision,invalidationKeys}=manualComponentRegeneration;
        const draft=await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        const source=checkpoints.manualReviewArtifact;
        const allowedComponents=['SCENARIO','REFERENCE','HINTS','RESOURCE','EXPLANATION'];
        const expectedReviewKey=`reviewUnit_${createHash('sha256').update(String(next.target?.itemId||'')).digest('hex').slice(0,40)}`;
        const expectedKeys=[`stage_COHERENCE_REVIEW_${String(next.reviewUnit||'')}`,expectedReviewKey].sort();
        if(Number(draft.rows[0]?.version)!==expectedRevision||draft.rows[0]?.status==='PUBLISHED'||current.baseRevision!==expectedRevision||
          current.stage!=='COHERENCE_REVIEW'||!['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(current.progress?.errorCode)||
          source?.artifactHash!==beforeHash||source?.unit!==next.reviewUnit||source?.kind!=='QUESTION'||source?.artifact?.removedFromActiveDraft===true||source?.artifact?.item?.id!==next.target?.itemId||
          next.sourceArtifactHash!==beforeHash||!allowedComponents.includes(next.component)||!next.referenceArtifact?.item||
          !Array.isArray(invalidationKeys)||JSON.stringify([...invalidationKeys].sort())!==JSON.stringify(expectedKeys))
          throw Object.assign(new Error('La pregunta, el componente o el destino cambió antes de iniciar la regeneración.'),{status:409,code:'AUTHORING_MANUAL_COMPONENT_REGENERATION_STALE'});
        const prior=checkpoints.manualComponentRegeneration;
        if(prior)checkpoints.manualComponentRegenerationHistory=[...(checkpoints.manualComponentRegenerationHistory||[]),prior];
        const priorQuestion=checkpoints.manualQuestionRegeneration;
        if(priorQuestion)checkpoints.manualQuestionRegenerationHistory=[...(checkpoints.manualQuestionRegenerationHistory||[]),priorQuestion];
        delete checkpoints.manualQuestionRegeneration;
        checkpoints.manualComponentRegenerationDecisions=[...(checkpoints.manualComponentRegenerationDecisions||[]),decision];
        checkpoints.manualComponentRegeneration=next;
        for(const key of invalidationKeys){
          const saved=checkpoints[key];
          if(!saved)continue;
          if(key.startsWith('stage_COHERENCE_REVIEW_')){
            checkpoints[`${key}_manual_component_regen_${next.sequence}`]=saved;
            const retryKey=`retry_${key}`;checkpoints[retryKey]=Number(checkpoints[retryKey]||0)+1;
          }else checkpoints[`manualComponentRegenerationReviewHistory_${next.sequence}`]=saved;
          delete checkpoints[key];
        }
      }
      if(manualPhaseRegeneration){
        const {expectedRevision,beforeHash,next,decision,invalidationKeys}=manualPhaseRegeneration;
        const draft=await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        const source=checkpoints.manualPhaseArtifact,question=checkpoints.manualReviewArtifact,design=checkpoints.designRecovery;
        const targets=Array.isArray(next.target?.items)?next.target.items:[];
        const expectedKeys=[...new Set(targets.map((row:any)=>`reviewUnit_${createHash('sha256').update(String(row.itemId||'')).digest('hex').slice(0,40)}`))].sort();
        const sourceTargets=source?.artifact?.itemTargets||[];
        const matchesSource=targets.length>0&&targets.every((row:any)=>sourceTargets.some((saved:any)=>saved.itemIndex===row.itemIndex&&saved.itemId===row.itemId));
        if(Number(draft.rows[0]?.version)!==expectedRevision||draft.rows[0]?.status==='PUBLISHED'||current.baseRevision!==expectedRevision||
          current.stage!=='COHERENCE_REVIEW'||!['AUTHORING_REVIEW_INCONSISTENT','AUTHORING_COHERENCE_REVIEW_INVALID','AUTHORING_STAGE_SCHEMA_INVALID'].includes(current.progress?.errorCode)||
          source?.kind!=='PHASE'||source.artifactHash!==beforeHash||next.sourceArtifactHash!==beforeHash||
          source.artifactHash!==createHash('sha256').update(canonicalAuthoringJson(source.artifact)).digest('hex')||
          Number(source.artifact?.phaseIndex)!==Number(next.target?.phaseIndex)||source.errorCode!==current.progress?.errorCode||
          question?.kind!=='QUESTION'||Number(question.artifact?.phaseIndex)!==Number(next.target?.phaseIndex)||
          !['VALIDATED','ACCEPTED_BY_TEACHER'].includes(String(design?.state))||design?.sourceHash!==source.artifact?.designHash||
          !matchesSource||!Array.isArray(invalidationKeys)||JSON.stringify([...invalidationKeys].sort())!==JSON.stringify(expectedKeys))
          throw Object.assign(new Error('La fase, el diseño global o sus destinos cambiaron antes de iniciar la regeneración.'),{status:409,code:'AUTHORING_MANUAL_PHASE_REGENERATION_STALE'});
        const prior=checkpoints.manualPhaseRegeneration;
        if(prior)checkpoints.manualPhaseRegenerationHistory=[...(checkpoints.manualPhaseRegenerationHistory||[]),prior];
        const priorQuestion=checkpoints.manualQuestionRegeneration;
        if(priorQuestion)checkpoints.manualQuestionRegenerationHistory=[...(checkpoints.manualQuestionRegenerationHistory||[]),priorQuestion];
        const priorComponent=checkpoints.manualComponentRegeneration;
        if(priorComponent)checkpoints.manualComponentRegenerationHistory=[...(checkpoints.manualComponentRegenerationHistory||[]),priorComponent];
        delete checkpoints.manualQuestionRegeneration;delete checkpoints.manualComponentRegeneration;
        checkpoints.manualPhaseRegenerationDecisions=[...(checkpoints.manualPhaseRegenerationDecisions||[]),decision];
        checkpoints.manualPhaseRegeneration=next;
        for(const key of invalidationKeys){
          const saved=checkpoints[key];if(!saved)continue;
          checkpoints[`manualPhaseRegenerationInvalidated_${next.sequence}_${createHash('sha256').update(key).digest('hex').slice(0,12)}`]={key,value:saved};
          delete checkpoints[key];
        }
      }
      if(humanAcceptance){
        const {decision,expectedRevision}=humanAcceptance;
        const draft=await client.query('SELECT version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        if(Number(draft.rows[0]?.version)!==expectedRevision||current.baseRevision!==expectedRevision
          ||checkpoints.humanEscalation?.requestId!==decision.requestId
          ||checkpoints.humanEscalation?.artifactHash!==decision.artifactHash||checkpoints.humanEscalation?.findingsHash!==decision.findingsHash)
          throw Object.assign(new Error('Cambió el contenido antes de registrar la decisión.'),{status:409,code:'AUTHORING_HUMAN_DECISION_STALE'});
        checkpoints.humanDecisions=[...(checkpoints.humanDecisions||[]),decision];
      }
      if(designRecovery){
        const draft=await client.query('SELECT version FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,current.draftId]);
        if(Number(draft.rows[0]?.version)!==designRecovery.expectedRevision||current.baseRevision!==designRecovery.expectedRevision
          ||checkpoints.designRecovery?.sourceHash!==designRecovery.artifactHash||Number(checkpoints.designRecoverySequence||0)!==designRecovery.sequence)
          throw Object.assign(new Error('Cambió el diseño o la revisión antes de reanudar.'),{status:409,code:'AUTHORING_DESIGN_RECOVERY_INVALID'});
        checkpoints.designRecoverySequence=designRecovery.sequence+1;
      }
      const hasUsableStage=Object.entries(checkpoints).some(([key,value]:[string,any])=>(key.startsWith('stage_')&&
        value&&typeof value==='object'&&value.output!==undefined&&value.finishReason!=='length'&&typeof value.promptHash==='string')||
        isRecoverableAuthoringResponseReceipt(key,value,current));
      if(!hasUsableStage)throw Object.assign(new Error('No hay una respuesta de etapa completa ni un recibo durable compatible para reanudar sin repetir la generación.'),{status:409,code:'AUTHORING_CHECKPOINT_NOT_RECOVERABLE'});
      const now=Date.now();
      const updated=await client.query(`UPDATE authoring_operations SET status='PENDING',stage='QUEUED',error_message=NULL,
          lease_token=NULL,lease_until=NULL,heartbeat_at=$3,updated_at=$3,
          progress=jsonb_build_object('message','Reanudando desde la última etapa guardada y compatible.','recoverable',true,'resumed',true,'artifactState','NO_COMPLETE_CANDIDATE'),
          checkpoints=$4::jsonb
        WHERE tenant_id=$1 AND id=$2 AND status='FAILED' AND candidate IS NULL RETURNING *`,[tenantId,id,now,JSON.stringify(checkpoints)]);
      if(!updated.rows[0]){
        const latest=await client.query(`SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2`,[tenantId,id]);
        return latest.rows[0]?this.mapRow(latest.rows[0]):null;
      }
      await client.query(`INSERT INTO outbox_events (id,tenant_id,event_type,payload,status,created_at,retry_count)
        VALUES ($1,$2,'authoring_generation',$3::jsonb,'PENDING',$4,0)`,
        [`evt_${randomUUID()}`,tenantId,JSON.stringify({tenantId,operationId:id}),now]);
      return this.mapRow(updated.rows[0]);
    });
  }

  /** Save an editable proposal without dispatching AI or changing the original request. */
  async saveDesignEdit(tenantId:string,id:string,expectedRevision:number,checkpointsHash:string,next:any):Promise<AuthoringOperationRecord|null>{
    return withTenant(this.pool,tenantId,async client=>{
      const row=(await client.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];
      if(!row)return null;
      const checkpoints=row.checkpoints||{};
      const draft=(await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,row.draft_id])).rows[0];
      if(Number(draft?.version)!==expectedRevision||Number(row.base_revision)!==expectedRevision||draft.status==='PUBLISHED')
        throw Object.assign(new Error('El borrador cambió antes de guardar.'),{status:409,code:'AUTHORING_DESIGN_EDIT_STALE'});
      if(checkpoints.designEdit?.inputHash===next.inputHash&&checkpoints.designEdit.actorId===next.actorId)return this.mapRow(row);
      if(row.status!=='FAILED'||row.candidate||createHash('sha256').update(canonicalAuthoringJson(checkpoints)).digest('hex')!==checkpointsHash)
        throw Object.assign(new Error('El diseño cambió antes de guardar.'),{status:409,code:'AUTHORING_DESIGN_EDIT_STALE'});
      const updatedCheckpoints={...checkpoints,designEdit:next,designEditHistory:[...(checkpoints.designEditHistory||[]),next]};
      const progress={...row.progress,errorCode:'AUTHORING_DESIGN_CORRECTION_REQUIRED',issues:next.issues,resumeAvailable:false,
        message:next.issues.length?'Diseño guardado; quedan campos por completar.':'Diseño guardado. Confirma continuar para generar las preguntas.'};
      const updated=await client.query('UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6 WHERE tenant_id=$1 AND id=$2 RETURNING *',
        [tenantId,id,JSON.stringify(updatedCheckpoints),JSON.stringify(progress),progress.message,Date.now()]);
      return this.mapRow(updated.rows[0]);
    });
  }

  /** Record that a teacher inspected one exact artifact after its automated report failed. */
  async recordManualReview(tenantId:string,id:string,expectedRevision:number,checkpointsHash:string,next:any):Promise<AuthoringOperationRecord|null>{
    return withTenant(this.pool,tenantId,async client=>{
      const row=(await client.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id])).rows[0];
      if(!row)return null;
      const checkpoints=row.checkpoints||{};
      const draft=(await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,row.draft_id])).rows[0];
      if(Number(draft?.version)!==expectedRevision||Number(row.base_revision)!==expectedRevision||draft.status==='PUBLISHED')
        throw Object.assign(new Error('La revisión del borrador cambió antes de registrar la decisión.'),{status:409,code:'AUTHORING_MANUAL_REVIEW_STALE'});
      if(row.status!=='FAILED'||row.candidate||createHash('sha256').update(canonicalAuthoringJson(checkpoints)).digest('hex')!==checkpointsHash)
        throw Object.assign(new Error('La evidencia de revisión cambió antes de guardar la decisión.'),{status:409,code:'AUTHORING_MANUAL_REVIEW_STALE'});
      if(checkpoints.manualReview?.inputHash===next.inputHash&&checkpoints.manualReview.actorId===next.actorId)return this.mapRow(row);
      const updatedCheckpoints={...checkpoints,manualReview:next,manualReviewHistory:[...(checkpoints.manualReviewHistory||[]),next]};
      const edited=Boolean(checkpoints.manualReviewArtifact?.reportArtifactHash&&checkpoints.manualReviewArtifact.artifactHash!==checkpoints.manualReviewArtifact.reportArtifactHash);
      const progress={...row.progress,authoringState:'TEACHER_DECISION_RECORDED',teacherDecision:next.decision,manualReviewRecorded:true,manualReviewAt:next.reviewedAt,
        manualReviewActorId:next.actorId,manualReviewReason:next.reason,reviewValidity:edited?'NOT_VALIDATED':'INVALID_REPORT',
        contentValidity:'NOT_ASSESSED',
        actionAvailability:{...row.progress?.actionAvailability,inspect:true,edit:checkpoints.manualReviewArtifact?.kind==='QUESTION',recordManualReview:false,publish:false},
        message:edited?'Decisión docente registrada para la versión editada; sigue sin validación automática y la publicación permanece bloqueada.':'Decisión docente registrada para el borrador. El informe automático sigue inválido y la publicación permanece bloqueada.'};
      const updated=await client.query('UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6 WHERE tenant_id=$1 AND id=$2 RETURNING *',
        [tenantId,id,JSON.stringify(updatedCheckpoints),JSON.stringify(progress),progress.message,Date.now()]);
      return this.mapRow(updated.rows[0]);
    });
  }

  /** Saves a teacher-edited recovery artifact without applying it or requeueing AI work. */
  async saveManualArtifactEdit(tenantId:string,id:string,expectedRevision:number,checkpointsHash:string,beforeHash:string,
    nextArtifactCheckpoint:any,editReceipt:any):Promise<AuthoringOperationRecord|null>{
    return withTenant(this.pool,tenantId,async client=>{
      const selected=await client.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id]);
      if(!selected.rows[0])return null;
      const row=selected.rows[0],checkpoints=row.checkpoints||{};
      const draft=(await client.query('SELECT version,status FROM workshop_drafts WHERE tenant_id=$1 AND id=$2 AND deleted_at IS NULL FOR UPDATE',[tenantId,row.draft_id])).rows[0];
      if(Number(draft?.version)!==expectedRevision||Number(row.base_revision)!==expectedRevision||draft.status==='PUBLISHED')
        throw Object.assign(new Error('El borrador cambió antes de guardar el contenido recuperado.'),{status:409,code:'AUTHORING_MANUAL_ARTIFACT_STALE'});
      const checkpointHash=createHash('sha256').update(canonicalAuthoringJson(checkpoints)).digest('hex');
      const source=checkpoints.manualReviewArtifact;
      if(row.status!=='FAILED'||row.stage!=='COHERENCE_REVIEW'||row.candidate||checkpointHash!==checkpointsHash
        ||!source||source.artifactHash!==beforeHash||source.errorCode!==row.progress?.errorCode)
        throw Object.assign(new Error('La evidencia cambió antes de guardar esta edición. Recarga el artefacto.'),{status:409,code:'AUTHORING_MANUAL_ARTIFACT_STALE'});
      const nextCheckpoints={...checkpoints,manualReviewArtifact:nextArtifactCheckpoint,manualReviewEdit:editReceipt,
        manualReviewEditHistory:[...(checkpoints.manualReviewEditHistory||[]),editReceipt]};
      const progress={...row.progress,manualArtifactEdited:true,manualArtifactRevision:editReceipt.sequence,manualArtifactAction:editReceipt.action,
        manualArtifactEditReason:editReceipt.reason,manualArtifactEditActorId:editReceipt.actorId,manualArtifactEditedAt:editReceipt.savedAt,
        contentValidity:'NOT_ASSESSED',reviewValidity:'NOT_VALIDATED',teacherDecision:'PENDING',manualReviewRecorded:false,
        manualReviewAt:null,manualReviewActorId:null,manualReviewReason:null,retryReviewAvailable:false,resumeAvailable:false,
        authoringState:editReceipt.action==='REMOVE_MANUAL_ARTIFACT'?'QUESTION_REMOVED_PENDING_REGENERATION':'CONTENT_EDITED_PENDING_REVIEW',
        actionAvailability:{...row.progress?.actionAvailability,inspect:true,edit:true,retryReview:false,recordManualReview:!editReceipt.removedFromActiveDraft,publish:false},
        message:editReceipt.action==='REMOVE_MANUAL_ARTIFACT'
          ?'La pregunta se retiró de la propuesta de recuperación. El espacio sigue pendiente; el diseño, sus dependencias y la publicación no cambiaron.'
          :'Edición guardada en la recuperación sin IA. La pregunta y su evaluación siguen pendientes de validación; el borrador y las dependencias no se aplicaron.'};
      const updated=await client.query('UPDATE authoring_operations SET checkpoints=$3::jsonb,progress=$4::jsonb,error_message=$5,updated_at=$6 WHERE tenant_id=$1 AND id=$2 AND status=\'FAILED\' RETURNING *',
        [tenantId,id,JSON.stringify(nextCheckpoints),JSON.stringify(progress),progress.message,Date.now()]);
      return updated.rows[0]?this.mapRow(updated.rows[0]):null;
    });
  }

  /** Persist a provider response even if cancellation wins while the provider is running. */
  async recordCheckpoint(tenantId:string,id:string,checkpoints:any,claimToken?:string):Promise<boolean>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`UPDATE authoring_operations SET checkpoints=checkpoints || $3::jsonb, updated_at=$4
        WHERE tenant_id=$1 AND id=$2 AND ($5::text IS NULL OR lease_token=$5 OR status='CANCELLED')`,
        [tenantId,id,JSON.stringify(checkpoints||{}),Date.now(),claimToken||null]);
      return (result.rowCount||0)>0;
    });
  }

  /** Idempotently archives a provider response before the gateway settles quota. */
  async recordResponseReceipt(tenantId:string,id:string,key:string,receipt:any):Promise<boolean>{
    if(!/^responseReceipt_[a-f0-9]{40}$/.test(key)||!receipt||typeof receipt!=='object'||
      !/^[a-f0-9]{64}$/.test(String(receipt.receiptHash||'')))
      throw Object.assign(new Error('El recibo de respuesta durable no tiene un binding válido.'),{code:'AUTHORING_RESPONSE_RECEIPT_INVALID'});
    return withTenant(this.pool,tenantId,async client=>{
      const selected=await client.query('SELECT checkpoints FROM authoring_operations WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[tenantId,id]);
      if(!selected.rows[0])return false;
      const raw=selected.rows[0].checkpoints,checkpoints=typeof raw==='string'?JSON.parse(raw):raw||{};
      const prior=checkpoints[key];
      if(prior){
        if(prior.receiptHash!==receipt.receiptHash)throw Object.assign(new Error('El mismo despacho ya tiene un recibo distinto; no se reemplazó.'),
          {code:'AUTHORING_RESPONSE_RECEIPT_CONFLICT'});
        return true;
      }
      await client.query(`UPDATE authoring_operations SET checkpoints=checkpoints || jsonb_build_object($3::text,$4::jsonb),updated_at=$5
        WHERE tenant_id=$1 AND id=$2`,[tenantId,id,key,JSON.stringify(receipt),Date.now()]);
      return true;
    });
  }

  async removeCheckpoint(tenantId:string,id:string,key:string):Promise<boolean>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`UPDATE authoring_operations SET checkpoints=(checkpoints-$3) || jsonb_build_object(
          $3 || '_invalidated_' || COALESCE((checkpoints->>('retry_' || $3))::int,0)::text,checkpoints->$3,
          'retry_' || $3,COALESCE((checkpoints->>('retry_' || $3))::int,0)+1),updated_at=$4
        WHERE tenant_id=$1 AND id=$2 AND status='FAILED' AND checkpoints ? $3`,[tenantId,id,key,Date.now()]);
      return (result.rowCount||0)>0;
    });
  }

  /** Persist resumable authoring state only while the same worker still owns an active operation. */
  async recordActiveCheckpoint(tenantId:string,id:string,checkpoints:any,claimToken?:string):Promise<boolean>{
    return withTenant(this.pool,tenantId,async client=>{
      const now=Date.now();
      const result=await client.query(`UPDATE authoring_operations SET checkpoints=checkpoints || $3::jsonb,updated_at=$4,heartbeat_at=$4,
          lease_until=CASE WHEN $5::text IS NULL THEN lease_until ELSE $4::bigint+180000::bigint END
        WHERE tenant_id=$1 AND id=$2 AND status='PENDING' AND ($5::text IS NULL OR lease_token=$5)`,
        [tenantId,id,JSON.stringify(checkpoints||{}),now,claimToken||null]);
      return (result.rowCount||0)>0;
    });
  }

  /** Claim one queued operation with a lease and fencing token. */
  async claimPending(tenantId:string,id:string,leaseMs=180000):Promise<{claimed:boolean;token:string|null;operation:AuthoringOperationRecord|null}>{
    const token=randomUUID(),now=Date.now();
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`UPDATE authoring_operations SET lease_token=$3,lease_until=$4,
        attempt_count=attempt_count+1,heartbeat_at=$5,stage='WORKER_STARTING',updated_at=$5,
        progress=jsonb_build_object('message','El motor de Daniela tomó la solicitud','attempt',attempt_count+1)
        WHERE tenant_id=$1 AND id=$2 AND status='PENDING' AND (lease_until IS NULL OR lease_until<$5)
        RETURNING *`,[tenantId,id,token,now+leaseMs,now]);
      if(result.rows[0])return {claimed:true,token,operation:this.mapRow(result.rows[0])};
      const existing=await client.query('SELECT * FROM authoring_operations WHERE tenant_id=$1 AND id=$2',[tenantId,id]);
      return {claimed:false,token:null,operation:existing.rows[0]?this.mapRow(existing.rows[0]):null};
    });
  }

  async findById(tenantId: string, id: string): Promise<AuthoringOperationRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM authoring_operations WHERE tenant_id = $1 AND id = $2',
        [tenantId, id]
      );
      if (!res.rowCount) return null;
      return this.mapRow(res.rows[0]);
    });
  }

  async findByRequestHash(
    tenantId: string,
    draftId: string,
    baseRevision: number,
    requestHash: string
  ): Promise<AuthoringOperationRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT * FROM authoring_operations
         WHERE tenant_id = $1 AND draft_id = $2 AND base_revision = $3 AND request_hash = $4 AND status = 'COMPLETED'
           AND progress->'candidateDisposition'->>'decision' IS DISTINCT FROM 'DISCARDED'
         ORDER BY updated_at DESC LIMIT 1`,
        [tenantId, draftId, baseRevision, requestHash]
      );
      if (!res.rowCount) return null;
      return this.mapRow(res.rows[0]);
    });
  }

  async findAnyByRequestHash(
    tenantId: string,
    draftId: string,
    baseRevision: number,
    requestHash: string
  ): Promise<AuthoringOperationRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        `SELECT * FROM authoring_operations
         WHERE tenant_id = $1 AND draft_id = $2 AND base_revision = $3 AND request_hash = $4
           AND status IN ('PENDING','COMPLETED')
           AND (status <> 'COMPLETED' OR progress->'candidateDisposition'->>'decision' IS DISTINCT FROM 'DISCARDED')
         ORDER BY created_at DESC LIMIT 1`,
        [tenantId, draftId, baseRevision, requestHash]
      );
      return res.rows[0] ? this.mapRow(res.rows[0]) : null;
    });
  }

  async update(op: AuthoringOperationRecord): Promise<void> {
    await this.persist(op, false);
  }

  /** Terminal generation updates win only while the operation is still pending. */
  async updateIfPending(op: AuthoringOperationRecord): Promise<boolean> {
    return this.persist(op, true);
  }

  /** Persist observed usage without changing the operation's terminal status. */
  async recordUsage(op: AuthoringOperationRecord): Promise<void> {
    await withTenant(this.pool, op.tenantId, async (client) => {
      await client.query(
        `UPDATE authoring_operations SET
          model = $3, prompt_tokens = $4, completion_tokens = $5, cached_tokens = $6,
          cost_usd = $7, usage_status = $8, usage_source = $9
         WHERE tenant_id = $1 AND id = $2`,
        [op.tenantId, op.id, op.model ?? null, op.promptTokens || 0, op.completionTokens || 0,
          op.cachedTokens || 0, op.costUsd || 0, op.usageStatus || 'UNKNOWN', op.usageSource || 'UNKNOWN']
      );
    });
  }

  private async persist(op: AuthoringOperationRecord, onlyIfPending: boolean): Promise<boolean> {
    return withTenant(this.pool, op.tenantId, async (client) => {
      const result = await client.query(
        `UPDATE authoring_operations SET
          status = $3::varchar,
          model = $4,
          prompt_tokens = $5,
          completion_tokens = $6,
          cached_tokens = $7,
          cost_usd = $8,
          duration_ms = $9,
          repaired = $10,
          candidate = $11,
          diff = $12,
          error_message = $13,
          updated_at = $14,
          usage_status = $15,
          usage_source = $16,
          stage = $17,
          progress = $18::jsonb,
          lease_token = CASE WHEN $3::varchar IN ('COMPLETED','FAILED','CANCELLED') THEN NULL ELSE lease_token END,
          lease_until = CASE WHEN $3::varchar IN ('COMPLETED','FAILED','CANCELLED') THEN NULL ELSE lease_until END
        WHERE tenant_id = $1 AND id = $2${onlyIfPending ? " AND status = 'PENDING' AND ($19::text IS NULL OR lease_token=$19)" : ''}`,
        this.values(op, true, onlyIfPending)
      );
      return (result.rowCount || 0) > 0;
    });
  }

  async cancel(tenantId: string, id: string): Promise<boolean> {
    return withTenant(this.pool, tenantId, async (client) => {
      const now=Date.now();
      const res = await client.query(
        `UPDATE authoring_operations SET status = 'CANCELLED', stage='CANCELLED',
           error_message='La generación fue cancelada por el docente.',
           progress=COALESCE(progress,'{}'::jsonb) || jsonb_build_object(
             'errorCode','AUTHORING_CANCELLED','message','Generación cancelada. El borrador y sus evidencias se conservan.',
             'cancelledAt',$3::bigint,'cancelledFromStage',stage,'resumeAvailable',false),
           lease_token=NULL, lease_until=NULL, updated_at = $3
         WHERE tenant_id = $1 AND id = $2 AND (status = 'PENDING' OR (status = 'FAILED' AND candidate IS NULL))`,
        [tenantId, id, now]
      );
      return (res.rowCount || 0) > 0;
    });
  }

  /** Cancels queued work atomically with draft soft-deletion; keeps checkpoints and usage receipts. */
  async cancelPendingForDraft(client:pg.PoolClient,tenantId:string,draftId:string,now=Date.now()):Promise<string[]> {
    const cancelled=await client.query(`UPDATE authoring_operations SET status='CANCELLED',stage='CANCELLED',
        error_message='El borrador fue retirado por el docente.',
        progress=COALESCE(progress,'{}'::jsonb) || jsonb_build_object(
          'errorCode','AUTHORING_CANCELLED','cancelReason','DRAFT_DELETED',
          'message','Borrador retirado. El historial, consumo y respuestas recibidas se conservan.',
          'cancelledAt',$3::bigint,'cancelledFromStage',stage,'resumeAvailable',false),
        lease_token=NULL,lease_until=NULL,updated_at=$3
      WHERE tenant_id=$1 AND draft_id=$2 AND status='PENDING' RETURNING id`,[tenantId,draftId,now]);
    const ids=cancelled.rows.map(row=>String(row.id));
    if(ids.length)await client.query(`UPDATE outbox_events SET status='CANCELLED',processed_at=$3
      WHERE tenant_id=$1 AND event_type='authoring_generation' AND status='PENDING'
        AND payload->>'operationId'=ANY($2::text[])`,[tenantId,ids,now]);
    return ids;
  }

  /** Last pre-dispatch guard: an operation must still be pending and its draft must not be tombstoned. */
  async isDispatchAllowed(tenantId:string,id:string,draftId:string,claimToken?:string):Promise<boolean>{
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`SELECT 1 FROM authoring_operations o
        JOIN workshop_drafts d ON d.tenant_id=o.tenant_id AND d.id=o.draft_id
        WHERE o.tenant_id=$1 AND o.id=$2 AND o.draft_id=$3 AND o.status='PENDING'
          AND d.deleted_at IS NULL AND ($4::text IS NULL OR o.lease_token=$4)`,[tenantId,id,draftId,claimToken||null]);
      return result.rowCount===1;
    });
  }

  private mapRow(row: any): AuthoringOperationRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      teacherId: row.teacher_id,
      draftId: row.draft_id,
      baseRevision: Number(row.base_revision),
      scope: row.scope,
      targetPhaseIndex: row.target_phase_index == null ? null : Number(row.target_phase_index),
      lockedFields: Array.isArray(row.locked_fields) ? row.locked_fields : JSON.parse(row.locked_fields || '[]'),
      requestHash: row.request_hash,
      status: row.status,
      model: row.model || null,
      promptTokens: Number(row.prompt_tokens || 0),
      completionTokens: Number(row.completion_tokens || 0),
      cachedTokens: Number(row.cached_tokens || 0),
      costUsd: Number(row.cost_usd || 0),
      usageStatus: row.usage_status || 'UNKNOWN',
      usageSource: row.usage_source || 'UNKNOWN',
      durationMs: Number(row.duration_ms || 0),
      repaired: Boolean(row.repaired),
      candidate: typeof row.candidate === 'string' ? JSON.parse(row.candidate) : row.candidate,
      diff: typeof row.diff === 'string' ? JSON.parse(row.diff) : row.diff,
      errorMessage: row.error_message || null,
      stage: row.stage || (row.status === 'PENDING' ? 'QUEUED' : row.status),
      progress: typeof row.progress === 'string' ? JSON.parse(row.progress) : row.progress || {},
      appliedRevision: row.applied_revision == null ? null : Number(row.applied_revision),
      appliedAt: row.applied_at == null ? null : Number(row.applied_at),
      idempotencyKey: row.idempotency_key || null,
      createdAt: Number(row.created_at),
      updatedAt: Number(row.updated_at)
    };
  }

  private values(op: AuthoringOperationRecord, update = false, includeLeaseToken = false): unknown[] {
    if (update) {
      return [
        op.tenantId, op.id, op.status, op.model ?? null,
        op.promptTokens || 0, op.completionTokens || 0, op.cachedTokens || 0,
        op.costUsd || 0, op.durationMs || 0, op.repaired || false,
        op.candidate ? JSON.stringify(op.candidate) : null,
        op.diff ? JSON.stringify(op.diff) : null, op.errorMessage ?? null,
        op.updatedAt, op.usageStatus || 'UNKNOWN', op.usageSource || 'UNKNOWN', op.stage || op.status,
        JSON.stringify(op.progress || {}), ...(includeLeaseToken?[op.workerClaimToken ?? null]:[])
      ];
    }
    return [
      op.id, op.tenantId, op.teacherId, op.draftId, op.baseRevision, op.scope,
      op.targetPhaseIndex ?? null, JSON.stringify(op.lockedFields || []), op.requestHash, op.status, op.model ?? null,
      op.promptTokens || 0, op.completionTokens || 0, op.cachedTokens || 0, op.costUsd || 0,
      op.durationMs || 0, op.repaired || false, op.candidate ? JSON.stringify(op.candidate) : null,
      op.diff ? JSON.stringify(op.diff) : null, op.errorMessage ?? null, op.createdAt, op.updatedAt,
      op.usageStatus || 'UNKNOWN', op.usageSource || 'UNKNOWN'
    ];
  }
}
