import crypto from 'node:crypto';
import type pg from 'pg';
import type {
  RolloverManifest,
  RolloverReceipt,
  RolloverResourceType,
  RolloverSelection
} from '@plataforma/contracts';

type OfferingSnapshot = RolloverManifest['sourceOffering'];
type InventoryItem = RolloverManifest['items'][number];
type PersistedRolloverItem = InventoryItem & { id: string; status: string; target_id: string | null; attempts: number; error_code: string | null; snapshot_payload?: any; snapshot_hash?: string | null; source_schema_version?: number | null };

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

function sha256(value: unknown): string {
  return crypto.createHash('sha256').update(typeof value === 'string' ? value : stable(value)).digest('hex');
}

function toOffering(row: any): OfferingSnapshot {
  return {
    id: row.id,
    subjectId: row.subject_id,
    periodId: row.period_id,
    status: row.status,
    revision: Number(row.revision)
  };
}

function contentHash(row: unknown, preferred?: unknown): string {
  if (typeof preferred === 'string' && /^[a-f0-9]{64}$/i.test(preferred)) return preferred.toLowerCase();
  return sha256(row);
}

export class PgAcademicRolloverRepository {
  private async curriculumRelations(client:pg.PoolClient,input:{tenantId:string;subjectId:string;offeringId:string;kind:string;ids:string[]}):Promise<Map<string,any>> {
    const {tenantId,subjectId,offeringId,kind,ids}=input;
    const result=new Map<string,any>(ids.map(id=>[id,{}]));
    if(!ids.length)return result;
    const scopeKey=`OFFER:${offeringId}`;
    const read=async(table:string,source:string,target:string,role?:string)=>{
      const rows=await client.query(`SELECT ${source} AS source_id,${target} AS target_id,origin,evidence,confidence,status,revision,approved_by_id,created_at${role?`,relation_role`:''}
        FROM ${table} WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3 AND ${source}=ANY($4::varchar[]) AND status='ACTIVE' ORDER BY ${source},${target}`,
        [tenantId,subjectId,scopeKey,ids]);
      for(const row of rows.rows){const item=result.get(row.source_id);if(item)item[role?row.relation_role:target]=(item[role?row.relation_role:target]||[]).concat({id:row.target_id,origin:row.origin,evidence:row.evidence,confidence:row.confidence,status:row.status,revision:Number(row.revision),approvedById:row.approved_by_id,createdAt:Number(row.created_at)});}
    };
    if(kind==='CONCEPT')await read('competency_concepts','concept_id','competency_id');
    if(kind==='LEARNING_OBJECTIVE'){
      await read('objective_competencies','objective_id','competency_id');
      await read('objective_concepts','objective_id','concept_id');
    }
    if(kind==='ACHIEVEMENT_CRITERION'){
      await read('criterion_competencies','criterion_id','competency_id');
      await read('criterion_objectives','criterion_id','objective_id');
      await read('criterion_concepts','criterion_id','concept_id','relation_role');
    }
    return result;
  }

  async setActorContext(client: pg.PoolClient, actorId: string): Promise<void> {
    await client.query("SELECT set_config('app.actor_id', $1, true)", [actorId]);
  }

  async isActiveInstitutionalAdmin(client: pg.PoolClient, tenantId: string, actorId: string): Promise<boolean> {
    const result = await client.query(
      `SELECT 1 FROM users WHERE tenant_id=$1 AND id=$2 AND role='admin' AND status='ACTIVE'`,
      [tenantId, actorId]
    );
    return result.rowCount === 1;
  }

  async loadOfferings(client: pg.PoolClient, tenantId: string, sourceId: string, targetId: string) {
    const result = await client.query(
      `SELECT id,subject_id,period_id,status,revision,source_offering_id
         FROM subject_offerings
        WHERE tenant_id=$1 AND id=ANY($2::varchar[])
        ORDER BY id FOR SHARE`,
      [tenantId, [sourceId, targetId]]
    );
    const source = result.rows.find(row => row.id === sourceId);
    const target = result.rows.find(row => row.id === targetId);
    return { source: source ? toOffering(source) : null, target: target ? toOffering(target) : null };
  }

  async hasReverseLineageCycle(client: pg.PoolClient, tenantId: string, sourceId: string, targetId: string): Promise<boolean> {
    const result = await client.query(`
      WITH RECURSIVE lineage(id, parent_id, path, cycle) AS (
        SELECT id, source_offering_id, ARRAY[id]::varchar[], FALSE
          FROM subject_offerings WHERE tenant_id=$1 AND id=$2
        UNION ALL
        SELECT parent.id, parent.source_offering_id, lineage.path || parent.id,
               parent.id=ANY(lineage.path)
          FROM lineage
          JOIN subject_offerings parent ON parent.tenant_id=$1 AND parent.id=lineage.parent_id
         WHERE lineage.parent_id IS NOT NULL AND NOT lineage.cycle
      )
      SELECT EXISTS(SELECT 1 FROM lineage WHERE id=$3) AS target_is_ancestor,
             EXISTS(SELECT 1 FROM lineage WHERE cycle) AS source_lineage_is_cyclic
    `, [tenantId, sourceId, targetId]);
    return Boolean(result.rows[0]?.target_is_ancestor || result.rows[0]?.source_lineage_is_cyclic);
  }

  async buildManifest(
    client: pg.PoolClient,
    tenantId: string,
    sourceOffering: OfferingSnapshot,
    targetOffering: OfferingSnapshot,
    selection: RolloverSelection
  ): Promise<RolloverManifest> {
    const items: InventoryItem[] = [];
    const omissions = new Map<string, { resourceType: RolloverResourceType | 'ALL'; reason: string; count: number }>();
    const counts: Record<string, number> = {};
    const omit = (resourceType: RolloverResourceType | 'ALL', reason: string, count: number) => {
      if (!count) return;
      const key = resourceType + ':' + reason;
      const current = omissions.get(key) || { resourceType, reason, count: 0 };
      current.count += count;
      omissions.set(key, current);
    };
    const push = (resourceType: RolloverResourceType, sourceId: string, revision: string | null,
      versionNumber: number | null, hash: string) => {
      items.push({ resourceType, sourceId, sourceRevision: revision, versionNumber, sourceHash: hash });
      counts[resourceType] = (counts[resourceType] || 0) + 1;
    };

    const curriculumTables: Array<{ table: string; resourceType: RolloverResourceType }> = [
      { table: 'competencies', resourceType: 'COMPETENCY' },
      { table: 'concepts', resourceType: 'CONCEPT' },
      { table: 'learning_objectives', resourceType: 'LEARNING_OBJECTIVE' },
      { table: 'curriculum_criteria', resourceType: 'ACHIEVEMENT_CRITERION' }
    ];
    for (const entry of curriculumTables) {
      const rows = await client.query(
        `SELECT id,scope_resolution,retired_at,to_jsonb(row_data) AS source_record
           FROM (SELECT t.* FROM ${entry.table} t WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3) row_data
          ORDER BY id`,
        [tenantId, sourceOffering.subjectId, sourceOffering.id]
      );
      const relationships=await this.curriculumRelations(client,{tenantId,subjectId:sourceOffering.subjectId,offeringId:sourceOffering.id,
        kind:entry.resourceType,ids:rows.rows.map((row:any)=>String(row.id))});
      for (const row of rows.rows) {
        if (row.scope_resolution !== 'RESOLVED') { omit(entry.resourceType, 'UNRESOLVED_SCOPE', 1); continue; }
        if (row.retired_at !== null) { omit(entry.resourceType, 'RETIRED', 1); continue; }
        if (!selection.curriculum) { omit(entry.resourceType, 'SELECTION_EXCLUDED', 1); continue; }
        push(entry.resourceType, row.id, null, null, sha256({entity:row.source_record,relations:relationships.get(String(row.id))||{}}));
      }
      const legacy = await client.query(
        `SELECT scope_resolution,COUNT(*)::int AS count FROM ${entry.table}
          WHERE tenant_id=$1 AND subject_id=$2 AND offering_id IS NULL
          GROUP BY scope_resolution`,
        [tenantId, sourceOffering.subjectId]
      );
      for (const row of legacy.rows) {
        if (row.scope_resolution === 'LEGACY_TEMPLATE') omit(entry.resourceType, 'LEGACY_TEMPLATE', row.count);
        else omit(entry.resourceType, 'UNRESOLVED_SCOPE', row.count);
      }
    }

    const workshops = await client.query(`
      SELECT w.id,w.status,w.published_version_number,v.content_hash,to_jsonb(v) AS source_record
        FROM workshops w
        LEFT JOIN workshop_versions v ON v.tenant_id=w.tenant_id AND v.workshop_id=w.id
          AND v.version_number=w.published_version_number
       WHERE w.tenant_id=$1 AND w.subject_id=$2 AND w.offering_id=$3
       ORDER BY w.id
    `, [tenantId, sourceOffering.subjectId, sourceOffering.id]);
    for (const row of workshops.rows) {
      if (!selection.publishedWorkshops) { omit('WORKSHOP', 'SELECTION_EXCLUDED', 1); continue; }
      if (row.status !== 'PUBLISHED') { omit('WORKSHOP', 'NOT_PUBLISHED', 1); continue; }
      if (!row.published_version_number || !row.source_record) { omit('WORKSHOP', 'MISSING_VERSION', 1); continue; }
      const version = Number(row.published_version_number);
      push('WORKSHOP', row.id, String(version), version, contentHash(row.source_record, row.content_hash));
    }
    const workshopLegacy = await client.query(
      `SELECT COUNT(*)::int AS count FROM workshops WHERE tenant_id=$1 AND subject_id=$2
        AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'`,
      [tenantId, sourceOffering.subjectId]
    );
    omit('WORKSHOP', 'LEGACY_TEMPLATE', workshopLegacy.rows[0]?.count || 0);

    const tutors = await client.query(`
      SELECT p.id,p.status,p.current_version_number,v.config
        FROM subject_tutor_profiles p
        LEFT JOIN subject_tutor_profile_versions v ON v.tenant_id=p.tenant_id AND v.subject_id=p.subject_id
          AND v.profile_id=p.id AND v.version_number=p.current_version_number
       WHERE p.tenant_id=$1 AND p.subject_id=$2 AND p.offering_id=$3
       ORDER BY p.id
    `, [tenantId, sourceOffering.subjectId, sourceOffering.id]);
    for (const row of tutors.rows) {
      if (!selection.tutorProfiles) { omit('TUTOR_PROFILE', 'SELECTION_EXCLUDED', 1); continue; }
      if (row.status !== 'ACTIVE') { omit('TUTOR_PROFILE', 'NOT_ACTIVE', 1); continue; }
      if (!row.config) { omit('TUTOR_PROFILE', 'MISSING_VERSION', 1); continue; }
      const version = Number(row.current_version_number);
      push('TUTOR_PROFILE', row.id, String(version), version, sha256(row.config));
    }
    const tutorLegacy = await client.query(
      `SELECT COUNT(*)::int AS count FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2
        AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'`,
      [tenantId, sourceOffering.subjectId]
    );
    omit('TUTOR_PROFILE', 'LEGACY_TEMPLATE', tutorLegacy.rows[0]?.count || 0);

    const bindings = await client.query(`
      SELECT b.id,b.source_id,b.binding_status,b.pinned_content_hash,s.source_status,s.content_hash
        FROM knowledge_source_bindings b
        JOIN knowledge_sources s ON s.tenant_id=b.tenant_id AND s.subject_id=b.subject_id AND s.id=b.source_id
       WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.offering_id=$3 AND b.binding_type='REFERENCE'
       ORDER BY b.id
    `, [tenantId, sourceOffering.subjectId, sourceOffering.id]);
    for (const row of bindings.rows) {
      if (!selection.knowledgeBindings) { omit('KNOWLEDGE_BINDING', 'SELECTION_EXCLUDED', 1); continue; }
      if (row.binding_status !== 'ACTIVE' || row.source_status !== 'ACTIVE') { omit('KNOWLEDGE_BINDING', 'NOT_ACTIVE', 1); continue; }
      const pin = row.pinned_content_hash || row.content_hash;
      if (typeof pin !== 'string' || !/^[a-f0-9]{64}$/i.test(pin)) { omit('KNOWLEDGE_BINDING', 'MISSING_SOURCE_HASH', 1); continue; }
      push('KNOWLEDGE_BINDING', row.id, pin.toLowerCase(), null, pin.toLowerCase());
    }
    const bindingLegacy = await client.query(
      `SELECT COUNT(*)::int AS count FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2
        AND offering_id IS NULL AND binding_type='REFERENCE'`,
      [tenantId, sourceOffering.subjectId]
    );
    omit('KNOWLEDGE_BINDING', 'LEGACY_TEMPLATE', bindingLegacy.rows[0]?.count || 0);

    const drafts = await client.query(`
      SELECT id,content_hash,to_jsonb(d) AS source_record FROM workshop_drafts d
       WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND scope_resolution='RESOLVED'
       ORDER BY id
    `, [tenantId, sourceOffering.subjectId, sourceOffering.id]);
    if (!selection.drafts) omit('WORKSHOP_DRAFT', 'SELECTION_EXCLUDED', drafts.rowCount || 0);
    else for (const row of drafts.rows) {
      push('WORKSHOP_DRAFT', row.id, null, null, contentHash(row.source_record, row.content_hash));
    }
    const draftLegacy = await client.query(
      `SELECT COUNT(*)::int AS count FROM workshop_drafts WHERE tenant_id=$1 AND subject_id=$2
        AND offering_id IS NULL AND scope_resolution='LEGACY_TEMPLATE'`,
      [tenantId, sourceOffering.subjectId]
    );
    omit('WORKSHOP_DRAFT', 'LEGACY_TEMPLATE', draftLegacy.rows[0]?.count || 0);

    const sections = await client.query(
      `SELECT id,to_jsonb(s) AS source_record FROM class_sections s
        WHERE tenant_id=$1 AND subject_id=$2 AND period_id=$3 AND offering_id=$4 AND scope_resolution='RESOLVED'
        ORDER BY id`,
      [tenantId, sourceOffering.subjectId, sourceOffering.periodId, sourceOffering.id]
    );
    if (!selection.sections) omit('SECTION', 'SELECTION_EXCLUDED', sections.rowCount || 0);
    else for (const row of sections.rows) {
      const sourceRecord = { ...row.source_record };
      for (const key of ['id','tenant_id','subject_id','period_id','offering_id','scope_resolution','teacher_id','created_at','updated_at']) delete sourceRecord[key];
      push('SECTION', row.id, null, null, sha256(sourceRecord));
    }

    counts.TOTAL = items.length;
    if (items.length > 5000) fail(422, 'ACADEMIC_ROLLOVER_PREVIEW_LIMIT', 'La selección supera 5.000 componentes. Reduce el alcance y vuelve a generar la vista previa.');
    const normalizedOmissions = [...omissions.values()].sort((a, b) =>
      String(a.resourceType).localeCompare(String(b.resourceType)) || a.reason.localeCompare(b.reason)
    ).map(item => ({ ...item, reason: item.reason as RolloverManifest['omissions'][number]['reason'] }));
    items.sort((a, b) => a.resourceType.localeCompare(b.resourceType) || a.sourceId.localeCompare(b.sourceId));
    return {
      schemaVersion: 1,
      sourceOffering,
      targetOffering,
      selection,
      counts,
      omissions: normalizedOmissions,
      items
    };
  }

  async createPreview(client: pg.PoolClient, input: {
    tenantId: string; actorId: string; requestId: string; subjectId: string;
    sourceOffering: OfferingSnapshot; targetOffering: OfferingSnapshot;
    payloadHash: string; manifest: RolloverManifest; manifestHash: string; now: number; expiresAt: number;
  }): Promise<RolloverReceipt> {
    const id = 'roll_' + crypto.randomUUID().replace(/-/g, '');
    const counts = JSON.stringify(input.manifest.counts);
    const inserted = await client.query(`
      INSERT INTO academic_rollover_operations(
        id,tenant_id,actor_id,request_id,subject_id,source_offering_id,source_period_id,
        target_offering_id,target_period_id,source_revision,target_revision,payload_sha256,
        manifest_json,manifest_sha256,status,revision,counts_json,created_at,updated_at,expires_at
      ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,'PREVIEWED',1,$15::jsonb,$16,$16,$17)
      ON CONFLICT (tenant_id,actor_id,request_id) DO NOTHING RETURNING id
    `, [id,input.tenantId,input.actorId,input.requestId,input.subjectId,input.sourceOffering.id,input.sourceOffering.periodId,
      input.targetOffering.id,input.targetOffering.periodId,input.sourceOffering.revision,input.targetOffering.revision,
      input.payloadHash,JSON.stringify(input.manifest),input.manifestHash,counts,input.now,input.expiresAt]);

    if (!inserted.rowCount) {
      const existing = await client.query(`
        SELECT id,request_id,payload_sha256,manifest_sha256,expires_at
          FROM academic_rollover_operations
         WHERE tenant_id=$1 AND actor_id=$2 AND request_id=$3 FOR UPDATE
      `, [input.tenantId,input.actorId,input.requestId]);
      const row = existing.rows[0];
      if (!row) fail(409, 'ACADEMIC_ROLLOVER_IDEMPOTENCY_CONFLICT', 'La solicitud está siendo procesada. Reintenta con el mismo identificador.');
      if (row.payload_sha256 !== input.payloadHash) fail(409, 'ACADEMIC_ROLLOVER_REQUEST_CONFLICT', 'El identificador ya se usó con una solicitud diferente.');
      if (Number(row.expires_at) <= input.now) fail(410, 'ACADEMIC_ROLLOVER_PREVIEW_EXPIRED', 'La vista previa venció. Genera una nueva con otro identificador.');
      if (row.manifest_sha256 !== input.manifestHash) fail(409, 'ACADEMIC_ROLLOVER_PREVIEW_STALE', 'Los recursos o sus versiones cambiaron desde la vista previa. Genera una nueva.');
      const existingReceipt = await this.getReceipt(client, input.tenantId, input.actorId, row.id);
      if (!existingReceipt) return fail(409, 'ACADEMIC_ROLLOVER_RECEIPT_INCONSISTENT', 'No se pudo recuperar el recibo de la vista previa.');
      return existingReceipt;
    }

    for (const item of input.manifest.items) {
      await client.query(`
        INSERT INTO academic_rollover_items(
          id,tenant_id,actor_id,operation_id,resource_type,source_id,source_revision,
          source_hash,version_number,status,attempts,created_at,updated_at
        ) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'PLANNED',0,$10,$10)
      `, ['rli_' + crypto.randomUUID().replace(/-/g, ''),input.tenantId,input.actorId,id,item.resourceType,
        item.sourceId,item.sourceRevision,item.sourceHash,item.versionNumber,input.now]);
    }
    const receipt = await this.getReceipt(client, input.tenantId, input.actorId, id);
    if (!receipt) return fail(500, 'ACADEMIC_ROLLOVER_RECEIPT_MISSING', 'No se pudo recuperar el recibo recién creado.');
    return receipt;
  }

  async getReceipt(client: pg.PoolClient, tenantId: string, actorId: string, id: string): Promise<RolloverReceipt | null> {
    const result = await client.query(`
      SELECT id,request_id,status,revision,created_at,expires_at,manifest_json,manifest_sha256,cancel_requested_at
        FROM academic_rollover_operations
       WHERE tenant_id=$1 AND actor_id=$2 AND id=$3
    `, [tenantId,actorId,id]);
    const row = result.rows[0];
    if (!row) return null;
    const itemResult = await client.query(`
      SELECT resource_type,source_id,source_revision,version_number,source_hash,status,target_id,attempts,error_code,snapshot_hash
        FROM academic_rollover_items
       WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3
       ORDER BY resource_type,source_id
    `, [tenantId,actorId,id]);
    const savedItems = (row.manifest_json?.items || []).map((item: any) => ({
      resourceType: item.resourceType, sourceId: item.sourceId, sourceRevision: item.sourceRevision,
      versionNumber: item.versionNumber, sourceHash: item.sourceHash
    }));
    const persistedItems = itemResult.rows.map(item => ({
      resourceType: item.resource_type, sourceId: item.source_id,
      sourceRevision: item.source_revision, versionNumber: item.version_number === null ? null : Number(item.version_number),
      sourceHash: item.source_hash.trim()
    }));
    if (stable(savedItems) !== stable(persistedItems.map(({status: _status,target_id: _targetId,attempts: _attempts,error_code: _errorCode,...item}: any) => item))) {
      fail(409, 'ACADEMIC_ROLLOVER_RECEIPT_INCONSISTENT', 'El manifiesto y el mapa de recursos no coinciden.');
    }
    const progress = {
      total: itemResult.rows.length,
      completed: itemResult.rows.filter(item => ['COMPLETED','SKIPPED'].includes(item.status)).length,
      failed: itemResult.rows.filter(item => item.status === 'FAILED').length,
      pending: itemResult.rows.filter(item => ['PLANNED','QUEUED','RUNNING'].includes(item.status)).length,
      cancelled: itemResult.rows.filter(item => item.status === 'CANCELLED').length,
      retryable: ['PARTIAL','FAILED'].includes(row.status)
        ? itemResult.rows.filter(item => item.status === 'FAILED' && item.snapshot_hash).length : 0
    };
    return {
      id: row.id,
      requestId: row.request_id,
      status: row.status,
      revision: Number(row.revision),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      manifestHash: row.manifest_sha256.trim(),
      manifest: row.manifest_json,
      cancelRequested: row.cancel_requested_at !== null && row.cancel_requested_at !== undefined,
      items: itemResult.rows.map(item => ({resourceType:item.resource_type,sourceId:item.source_id,status:item.status,
        targetId:item.target_id,attempts:Number(item.attempts),errorCode:item.error_code})),
      progress
    };
  }

  async loadOperation(client: pg.PoolClient, tenantId: string, actorId: string, id: string, lock = false): Promise<any | null> {
    const result = await client.query(`SELECT * FROM academic_rollover_operations
      WHERE tenant_id=$1 AND actor_id=$2 AND id=$3 ${lock ? 'FOR UPDATE' : ''}`,[tenantId,actorId,id]);
    return result.rows[0] || null;
  }

  async loadItems(client: pg.PoolClient, tenantId: string, actorId: string, operationId: string, lock = false): Promise<any[]> {
    const result = await client.query(`SELECT * FROM academic_rollover_items
      WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3
      ORDER BY CASE resource_type WHEN 'COMPETENCY' THEN 1 WHEN 'CONCEPT' THEN 2 WHEN 'LEARNING_OBJECTIVE' THEN 3
        WHEN 'ACHIEVEMENT_CRITERION' THEN 4 WHEN 'SECTION' THEN 5 WHEN 'WORKSHOP' THEN 6 WHEN 'WORKSHOP_DRAFT' THEN 7
        WHEN 'TUTOR_PROFILE' THEN 8 WHEN 'KNOWLEDGE_BINDING' THEN 9 ELSE 10 END, source_id
      ${lock ? 'FOR UPDATE' : ''}`,[tenantId,actorId,operationId]);
    return result.rows;
  }

  async captureSnapshot(client: pg.PoolClient, input: {tenantId:string; subjectId:string; sourceOfferingId:string; targetOfferingId:string; item:InventoryItem}): Promise<{payload:any;hash:string}> {
    const {tenantId,subjectId,sourceOfferingId,targetOfferingId,item}=input;
    const id=(prefix:string)=>`${prefix}_${crypto.randomUUID().replace(/-/g,'')}`;
    let payload:any;
    const curriculumTables: Record<string,string> = {COMPETENCY:'competencies',CONCEPT:'concepts',LEARNING_OBJECTIVE:'learning_objectives',ACHIEVEMENT_CRITERION:'curriculum_criteria'};
    if (curriculumTables[item.resourceType]) {
      const table=curriculumTables[item.resourceType];
      const result=await client.query(`SELECT to_jsonb(t) AS source_record FROM ${table} t
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND id=$4 AND retired_at IS NULL AND scope_resolution='RESOLVED'`,
        [tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','Un componente curricular cambió después de la vista previa.');
      const relations=(await this.curriculumRelations(client,{tenantId,subjectId,offeringId:sourceOfferingId,kind:item.resourceType,ids:[item.sourceId]})).get(item.sourceId)||{};
      const hash=sha256({entity:result.rows[0].source_record,relations});
      if(hash!==item.sourceHash)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','El currículo o sus relaciones cambiaron después de la vista previa.');
      payload={resourceType:item.resourceType,source:result.rows[0].source_record,relations,targetId:id('roll_curr')};
    } else if(item.resourceType==='WORKSHOP') {
      const result=await client.query(`SELECT to_jsonb(w) AS workshop,to_jsonb(v) AS version
        FROM workshops w JOIN workshop_versions v ON v.tenant_id=w.tenant_id AND v.workshop_id=w.id AND v.version_number=w.published_version_number
        WHERE w.tenant_id=$1 AND w.subject_id=$2 AND w.offering_id=$3 AND w.id=$4 AND w.status='PUBLISHED'`,
        [tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','La versión publicada cambió después de la vista previa.');
      payload={resourceType:item.resourceType,...result.rows[0],targetId:id('roll_draft')};
    } else if(item.resourceType==='WORKSHOP_DRAFT') {
      const result=await client.query(`SELECT to_jsonb(d) AS source_record FROM workshop_drafts d
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND id=$4 AND deleted_at IS NULL AND status<>'PUBLISHED'`,
        [tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','El borrador cambió o dejó de estar disponible.');
      payload={resourceType:item.resourceType,source:result.rows[0].source_record,targetId:id('roll_draft')};
    } else if(item.resourceType==='TUTOR_PROFILE') {
      const result=await client.query(`SELECT to_jsonb(p) AS profile,to_jsonb(v) AS version
        FROM subject_tutor_profiles p JOIN subject_tutor_profile_versions v ON v.tenant_id=p.tenant_id AND v.subject_id=p.subject_id
          AND v.profile_id=p.id AND v.version_number=p.current_version_number
        WHERE p.tenant_id=$1 AND p.subject_id=$2 AND p.offering_id=$3 AND p.id=$4 AND p.status='ACTIVE'`,
        [tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','El tutor cambió o dejó de estar activo.');
      payload={resourceType:item.resourceType,...result.rows[0],targetId:id('roll_tutor')};
    } else if(item.resourceType==='KNOWLEDGE_BINDING') {
      const result=await client.query(`SELECT to_jsonb(b) AS binding,s.content_hash,s.source_status
        FROM knowledge_source_bindings b JOIN knowledge_sources s ON s.tenant_id=b.tenant_id AND s.subject_id=b.subject_id AND s.id=b.source_id
        WHERE b.tenant_id=$1 AND b.subject_id=$2 AND b.offering_id=$3 AND b.id=$4 AND b.binding_type='REFERENCE'
          AND b.binding_status='ACTIVE' AND s.source_status='ACTIVE'`,[tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','La autorización documental cambió después de la vista previa.');
      payload={resourceType:item.resourceType,...result.rows[0],targetId:id('roll_binding')};
    } else if(item.resourceType==='SECTION') {
      const result=await client.query(`SELECT to_jsonb(s) AS source_record FROM class_sections s
        WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND id=$4 AND scope_resolution='RESOLVED'`,
        [tenantId,subjectId,sourceOfferingId,item.sourceId]);
      if(!result.rowCount)fail(409,'ACADEMIC_ROLLOVER_SOURCE_CHANGED','La sección cambió después de la vista previa.');
      payload={resourceType:item.resourceType,source:result.rows[0].source_record,targetOfferingId,targetId:id('roll_section')};
    } else fail(422,'ACADEMIC_ROLLOVER_RESOURCE_UNSUPPORTED','El tipo de recurso no se puede copiar.');
    const snapshotBytes=Buffer.byteLength(stable(payload),'utf8');
    if(snapshotBytes>2_000_000)fail(413,'ACADEMIC_ROLLOVER_SNAPSHOT_TOO_LARGE','Un componente supera el tamaño máximo seguro para su snapshot.');
    return {payload,hash:sha256(payload)};
  }
}
