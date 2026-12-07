import crypto from 'node:crypto';
import type pg from 'pg';
import type { SecurityPrincipal } from '@plataforma/domain';
import {
  RolloverPreviewSchema,
  RolloverCommandSchema,
  RolloverCancelSchema,
  type RolloverManifest,
  type RolloverPreviewRequest,
  type RolloverReceipt,
  type RolloverSelection
} from '@plataforma/contracts';
import { withTenant } from '../../db/tenant-context.js';
import { PgAcademicRolloverRepository } from '../../infrastructure/pg/academic-rollover.repo.js';
import { OutboxService } from '../../jobs/outbox.js';
import { PgAuditRepository } from '../../infrastructure/pg/audit.repo.js';

const fail = (status: number, code: string, message: string): never => {
  throw Object.assign(new Error(message), { status, code });
};

function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + stable(record[key])).join(',') + '}';
  }
  return JSON.stringify(value) ?? 'null';
}

function hash(value: unknown): string {
  return crypto.createHash('sha256').update(stable(value)).digest('hex');
}

function selectionOf(input?: RolloverPreviewRequest['selection']): RolloverSelection {
  return {
    curriculum: input?.curriculum ?? true,
    publishedWorkshops: input?.publishedWorkshops ?? true,
    tutorProfiles: input?.tutorProfiles ?? true,
    knowledgeBindings: input?.knowledgeBindings ?? true,
    drafts: input?.drafts ?? false,
    sections: input?.sections ?? false
  };
}

function requireInstitutionAdmin(principal: SecurityPrincipal): void {
  if (!principal?.userId || !principal.tenantId || principal.isSuperAdmin || String(principal.role).toLowerCase() !== 'admin') {
    fail(403, 'FORBIDDEN', 'Esta acción requiere una cuenta administradora de la institución.');
  }
}

export class AcademicRolloverService {
  constructor(
    private readonly pool: pg.Pool,
    private readonly repo = new PgAcademicRolloverRepository(),
    private readonly now: () => number = () => Date.now()
  ) {}

  async preview(principal: SecurityPrincipal, rawInput: RolloverPreviewRequest): Promise<RolloverReceipt> {
    requireInstitutionAdmin(principal);
    const input = RolloverPreviewSchema.parse(rawInput);
    const selection = selectionOf(input.selection);
    const normalizedInput = { ...input, selection };
    const payloadHash = hash(normalizedInput);
    return withTenant(this.pool, principal.tenantId, async client => {
      await this.repo.setActorContext(client, principal.userId);
      if (!await this.repo.isActiveInstitutionalAdmin(client, principal.tenantId, principal.userId)) {
        fail(403, 'FORBIDDEN', 'La cuenta no es un administrador institucional activo.');
      }
      const { source, target } = await this.repo.loadOfferings(
        client, principal.tenantId, input.sourceOfferingId, input.targetOfferingId
      );
      if (!source || !target) return fail(404, 'ACADEMIC_ROLLOVER_OFFERING_NOT_FOUND', 'No se encontró una edición académica de la solicitud.');
      this.validatePair(source, target);
      if (await this.repo.hasReverseLineageCycle(client, principal.tenantId, source.id, target.id)) {
        fail(409, 'ACADEMIC_ROLLOVER_LINEAGE_CYCLE', 'La relación entre las ediciones produciría un ciclo de herencia.');
      }
      const manifest = await this.repo.buildManifest(client, principal.tenantId, source, target, selection);
      const manifestHash = hash(manifest);
      const now = this.now();
      return this.repo.createPreview(client, {
        tenantId: principal.tenantId,
        actorId: principal.userId,
        requestId: input.requestId,
        subjectId: source.subjectId,
        sourceOffering: source,
        targetOffering: target,
        payloadHash,
        manifest,
        manifestHash,
        now,
        expiresAt: now + 24 * 60 * 60 * 1000
      });
    });
  }

  async get(principal: SecurityPrincipal, id: string): Promise<RolloverReceipt> {
    requireInstitutionAdmin(principal);
    if (typeof id !== 'string' || !id.trim() || id.length > 64) fail(400, 'ACADEMIC_ROLLOVER_ID_INVALID', 'El identificador de la vista previa no es válido.');
    return withTenant(this.pool, principal.tenantId, async client => {
      await this.repo.setActorContext(client, principal.userId);
      if (!await this.repo.isActiveInstitutionalAdmin(client, principal.tenantId, principal.userId)) {
        fail(403, 'FORBIDDEN', 'La cuenta no es un administrador institucional activo.');
      }
      const receipt = await this.repo.getReceipt(client, principal.tenantId, principal.userId, id);
      if (!receipt) return fail(404, 'ACADEMIC_ROLLOVER_PREVIEW_NOT_FOUND', 'No se encontró la vista previa.');
      const now = this.now();
      if (receipt.status === 'PREVIEWED' && receipt.expiresAt <= now) fail(410, 'ACADEMIC_ROLLOVER_PREVIEW_EXPIRED', 'La vista previa venció. Genera una nueva para continuar.');
      if (receipt.status !== 'PREVIEWED') return receipt;
      const { source, target } = await this.repo.loadOfferings(client, principal.tenantId,
        receipt.manifest.sourceOffering.id, receipt.manifest.targetOffering.id);
      if (!source || !target) return fail(409, 'ACADEMIC_ROLLOVER_PREVIEW_STALE', 'Una de las ediciones cambió o dejó de estar disponible. Genera una nueva.');
      this.validatePair(source, target);
      if (await this.repo.hasReverseLineageCycle(client, principal.tenantId, source.id, target.id)) {
        fail(409, 'ACADEMIC_ROLLOVER_PREVIEW_STALE', 'La relación entre las ediciones ya no es válida. Genera una nueva.');
      }
      const currentManifest = await this.repo.buildManifest(client, principal.tenantId, source, target, receipt.manifest.selection);
      if (hash(currentManifest) !== receipt.manifestHash) {
        fail(409, 'ACADEMIC_ROLLOVER_PREVIEW_STALE', 'Cambió una edición o uno de sus recursos desde la vista previa. Genera una nueva.');
      }
      return receipt;
    });
  }

  async execute(principal: SecurityPrincipal, id: string, rawCommand: unknown): Promise<RolloverReceipt> {
    requireInstitutionAdmin(principal);
    const command=RolloverCommandSchema.parse(rawCommand);
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.repo.setActorContext(client,principal.userId);
      if(!await this.repo.isActiveInstitutionalAdmin(client,principal.tenantId,principal.userId))
        fail(403,'FORBIDDEN','La cuenta no es un administrador institucional activo.');
      const operation=await this.repo.loadOperation(client,principal.tenantId,principal.userId,id,true);
      if(!operation)fail(404,'ACADEMIC_ROLLOVER_PREVIEW_NOT_FOUND','No se encontró la vista previa.');
      if(operation.last_command_id===command.requestId&&operation.last_command_type==='EXECUTE') {
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);
        if(prior)return prior;
      }
      if(operation.status!=='PREVIEWED') {
        if(operation.manifest_sha256!==command.manifestHash)fail(409,'ACADEMIC_ROLLOVER_REQUEST_CONFLICT','El manifiesto de la operación ya cambió.');
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);
        if(prior)return prior;
      }
      if(Number(operation.revision)!==command.expectedRevision)fail(409,'ACADEMIC_ROLLOVER_REVISION_CONFLICT','La vista previa cambió. Actualízala antes de confirmar.');
      if(operation.manifest_sha256.trim()!==command.manifestHash)fail(409,'ACADEMIC_ROLLOVER_PREVIEW_STALE','El hash del manifiesto no coincide. Genera una vista previa nueva.');
      const now=this.now();
      if(Number(operation.expires_at)<=now)fail(410,'ACADEMIC_ROLLOVER_PREVIEW_EXPIRED','La vista previa venció. Genera una nueva.');
      const {source,target}=await this.repo.loadOfferings(client,principal.tenantId,operation.source_offering_id,operation.target_offering_id);
      if(!source||!target)return fail(409,'ACADEMIC_ROLLOVER_PREVIEW_STALE','Una de las ediciones ya no existe. Genera una vista previa nueva.');
      this.validatePair(source,target);
      const current=await this.repo.buildManifest(client,principal.tenantId,source,target,operation.manifest_json.selection);
      if(hash(current)!==operation.manifest_sha256.trim())fail(409,'ACADEMIC_ROLLOVER_PREVIEW_STALE','Cambió una edición o un recurso desde la vista previa. Genera una nueva.');
      const items=await this.repo.loadItems(client,principal.tenantId,principal.userId,id,true);
      let totalSnapshotBytes=0;
      for(const item of items) {
        const entry={resourceType:item.resource_type as RolloverManifest['items'][number]['resourceType'],sourceId:item.source_id,
          sourceRevision:item.source_revision,versionNumber:item.version_number===null?null:Number(item.version_number),sourceHash:String(item.source_hash).trim()};
        const captured=await this.repo.captureSnapshot(client,{tenantId:principal.tenantId,subjectId:operation.subject_id,
          sourceOfferingId:operation.source_offering_id,targetOfferingId:operation.target_offering_id,item:entry});
        totalSnapshotBytes+=Buffer.byteLength(stable(captured.payload),'utf8');
        if(totalSnapshotBytes>50_000_000)fail(413,'ACADEMIC_ROLLOVER_SNAPSHOT_BUDGET_EXCEEDED','La copia supera el límite seguro de snapshot para una sola operación. Reduce la selección.');
        await client.query(`UPDATE academic_rollover_items SET snapshot_payload=$4::jsonb,snapshot_hash=$5,
          source_schema_version=1,status='QUEUED',error_code=NULL,updated_at=$6
          WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$7`,
          [principal.tenantId,principal.userId,id,JSON.stringify(captured.payload),captured.hash,now,item.id]);
      }
      await client.query(`UPDATE academic_rollover_operations SET status='QUEUED',revision=revision+1,
        last_command_id=$4,last_command_type='EXECUTE',error_code=NULL,updated_at=$5
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[principal.tenantId,principal.userId,id,command.requestId,now]);
      await OutboxService.add(client,{id:this.outboxId(id,'EXECUTE',command.requestId),tenantId:principal.tenantId,
        eventType:'academic_rollover',payload:{tenantId:principal.tenantId,actorId:principal.userId,operationId:id}});
      const receipt=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);
      if(!receipt)return fail(500,'ACADEMIC_ROLLOVER_RECEIPT_MISSING','No se pudo recuperar el recibo de ejecución.');
      return receipt;
    });
  }

  async retry(principal: SecurityPrincipal, id: string, rawCommand: unknown): Promise<RolloverReceipt> {
    requireInstitutionAdmin(principal);
    const command=RolloverCommandSchema.parse(rawCommand);
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.repo.setActorContext(client,principal.userId);
      if(!await this.repo.isActiveInstitutionalAdmin(client,principal.tenantId,principal.userId))
        fail(403,'FORBIDDEN','La cuenta no es un administrador institucional activo.');
      const operation=await this.repo.loadOperation(client,principal.tenantId,principal.userId,id,true);
      if(!operation)fail(404,'ACADEMIC_ROLLOVER_PREVIEW_NOT_FOUND','No se encontró la operación.');
      if(operation.last_command_id===command.requestId&&operation.last_command_type==='RETRY') {
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id); if(prior)return prior;
      }
      if(['QUEUED','RUNNING'].includes(operation.status)&&operation.manifest_sha256.trim()===command.manifestHash) {
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id); if(prior)return prior;
      }
      if(!['PARTIAL','FAILED'].includes(operation.status))fail(409,'ACADEMIC_ROLLOVER_RETRY_NOT_ALLOWED','Sólo se pueden reintentar operaciones parciales o fallidas.');
      if(Number(operation.revision)!==command.expectedRevision||operation.manifest_sha256.trim()!==command.manifestHash)
        fail(409,'ACADEMIC_ROLLOVER_REVISION_CONFLICT','La operación cambió. Actualiza el recibo antes de reintentar.');
      const now=this.now();
      const reset=await client.query(`UPDATE academic_rollover_items SET status='QUEUED',error_code=NULL,updated_at=$4
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status='FAILED' AND snapshot_payload IS NOT NULL`,
        [principal.tenantId,principal.userId,id,now]);
      if(!reset.rowCount)fail(409,'ACADEMIC_ROLLOVER_NO_RETRYABLE_ITEMS','No hay componentes fallidos con snapshot para reintentar.');
      await client.query(`UPDATE academic_rollover_operations SET status='QUEUED',revision=revision+1,
        lease_owner=NULL,lease_until=NULL,last_command_id=$4,last_command_type='RETRY',error_code=NULL,updated_at=$5
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,[principal.tenantId,principal.userId,id,command.requestId,now]);
      await OutboxService.add(client,{id:this.outboxId(id,'RETRY',command.requestId),tenantId:principal.tenantId,
        eventType:'academic_rollover',payload:{tenantId:principal.tenantId,actorId:principal.userId,operationId:id}});
      const receipt=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);
      if(!receipt)return fail(500,'ACADEMIC_ROLLOVER_RECEIPT_MISSING','No se pudo recuperar el recibo de reanudación.');
      return receipt;
    });
  }

  async cancel(principal: SecurityPrincipal, id: string, rawCommand: unknown): Promise<RolloverReceipt> {
    requireInstitutionAdmin(principal);
    const command=RolloverCancelSchema.parse(rawCommand);
    return withTenant(this.pool,principal.tenantId,async client=>{
      await this.repo.setActorContext(client,principal.userId);
      if(!await this.repo.isActiveInstitutionalAdmin(client,principal.tenantId,principal.userId))
        fail(403,'FORBIDDEN','La cuenta no es un administrador institucional activo.');
      const operation=await this.repo.loadOperation(client,principal.tenantId,principal.userId,id,true);
      if(!operation)fail(404,'ACADEMIC_ROLLOVER_PREVIEW_NOT_FOUND','No se encontró la operación.');
      if(operation.last_command_id===command.requestId&&operation.last_command_type==='CANCEL') {
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);if(prior)return prior;
      }
      if(operation.status==='CANCELLED'||operation.cancel_requested_at) {
        const prior=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);if(prior)return prior;
      }
      if(operation.status==='COMPLETED')fail(409,'ACADEMIC_ROLLOVER_CANCEL_NOT_ALLOWED','La operación ya terminó; no hay trabajo pendiente que cancelar.');
      if(!['PREVIEWED','QUEUED','RUNNING','PARTIAL','FAILED'].includes(operation.status))
        fail(409,'ACADEMIC_ROLLOVER_CANCEL_NOT_ALLOWED','El estado actual no permite cancelar esta operación.');
      if(Number(operation.revision)!==command.expectedRevision||String(operation.manifest_sha256).trim()!==command.manifestHash)
        fail(409,'ACADEMIC_ROLLOVER_REVISION_CONFLICT','La operación cambió. Actualiza el recibo antes de cancelar.');

      const now=this.now(),activeLease=operation.status==='RUNNING'&&Boolean(operation.lease_owner)&&Number(operation.lease_until)>now;
      if(!activeLease) await client.query(`UPDATE academic_rollover_items SET status='CANCELLED',error_code=NULL,updated_at=$4
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND status IN ('PLANNED','QUEUED','RUNNING')`,
        [principal.tenantId,principal.userId,id,now]);
      await client.query(`UPDATE academic_rollover_operations SET
        status=CASE WHEN $4 THEN status ELSE 'CANCELLED' END,
        cancel_requested_at=COALESCE(cancel_requested_at,$5),
        lease_owner=CASE WHEN $4 THEN lease_owner ELSE NULL END,
        lease_until=CASE WHEN $4 THEN lease_until ELSE NULL END,
        fencing_token=CASE WHEN $4 THEN fencing_token ELSE fencing_token+1 END,
        revision=revision+1,last_command_id=$6,last_command_type='CANCEL',updated_at=$5
        WHERE tenant_id=$1 AND actor_id=$2 AND id=$3`,
        [principal.tenantId,principal.userId,id,activeLease,now,command.requestId]);
      await new PgAuditRepository(this.pool).appendWithinTransaction(client,{
        id:`aud_${crypto.randomUUID().replace(/-/g,'')}`,tenantId:principal.tenantId,actorId:principal.userId,
        actorRole:'admin',action:'ACADEMIC_ROLLOVER_CANCEL_REQUESTED',entity:'academic_rollover_operation',entityId:id,
        correlationId:command.requestId,timestamp:now,metadata:{reason:command.reason,statusBefore:operation.status,activeLease}
      });
      const receipt=await this.repo.getReceipt(client,principal.tenantId,principal.userId,id);
      if(!receipt)return fail(500,'ACADEMIC_ROLLOVER_RECEIPT_MISSING','No se pudo recuperar el recibo de cancelación.');
      return receipt;
    });
  }

  private outboxId(operationId:string,action:string,requestId:string):string {
    return 'evt_roll_'+crypto.createHash('sha256').update(`${operationId}:${action}:${requestId}`).digest('hex').slice(0,40);
  }

  private validatePair(source: { id: string; subjectId: string; periodId: string; status: string },
    target: { id: string; subjectId: string; periodId: string; status: string }): void {
    if (source.id === target.id || source.subjectId !== target.subjectId || source.periodId === target.periodId) {
      fail(422, 'ACADEMIC_ROLLOVER_OFFERING_MISMATCH', 'El origen y destino deben ser ediciones distintas de la misma materia y períodos diferentes.');
    }
    if (!['ACTIVE', 'CLOSED'].includes(source.status)) {
      fail(409, 'ACADEMIC_ROLLOVER_SOURCE_NOT_READY', 'La edición de origen debe estar activa o cerrada.');
    }
    if (target.status !== 'PREPARING') {
      fail(409, 'ACADEMIC_ROLLOVER_TARGET_NOT_PREPARING', 'La edición destino debe permanecer en preparación durante la herencia.');
    }
  }
}
