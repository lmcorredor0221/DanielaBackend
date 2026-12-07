import type pg from 'pg';
import crypto from 'node:crypto';
import type { KnowledgeSourceDto } from '@plataforma/contracts';
import type {
  KnowledgeRepository,
  KnowledgeChunkRecord,
  KnowledgeSearchItem
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';

export interface OfferingKnowledgeBindingInput {
  tenantId:string; subjectId:string; sourceId:string; offeringId:string; actorId?:string;
  purpose:'AUTHORING_GUIDANCE'|'COURSE_CONTENT'|'CASE'|'PRIVATE_REFERENCE';
  draftId?:string; tutorProfileId?:string;
}

/** Bind an existing verified source by immutable hash; no source/chunk/blob is copied. */
export async function bindKnowledgeSourceToOffering(client:pg.PoolClient,input:OfferingKnowledgeBindingInput){
  if(input.draftId&&input.tutorProfileId)throw Object.assign(new Error('Una fuente se vincula a un taller o tutor, no a ambos.'),{status:422,code:'DOCUMENT_SOURCE_REFERENCE_INVALID'});
  if(input.purpose==='PRIVATE_REFERENCE'&&!input.draftId&&!input.tutorProfileId)
    throw Object.assign(new Error('Una referencia privada requiere un consumidor concreto.'),{status:422,code:'PRIVATE_SOURCE_SCOPE_REQUIRED'});
  const source=(await client.query(`SELECT content_hash,verified,source_status FROM knowledge_sources
    WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 FOR SHARE`,[input.tenantId,input.subjectId,input.sourceId])).rows[0];
  if(!source||!source.verified||source.source_status!=='ACTIVE'||!source.content_hash)
    throw Object.assign(new Error('Sólo se pueden vincular fuentes verificadas, activas y con hash de contenido.'),{status:409,code:'SOURCE_NOT_BINDABLE'});
  const offering=(await client.query('SELECT id FROM subject_offerings WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[input.tenantId,input.subjectId,input.offeringId])).rows[0];
  if(!offering)throw Object.assign(new Error('La edición académica no corresponde a la materia o institución.'),{status:404,code:'ACADEMIC_CONTEXT_NOT_FOUND'});
  const targetId=input.draftId||input.tutorProfileId;
  if(targetId){
    const target=input.draftId
      ?(await client.query('SELECT offering_id FROM workshop_drafts WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 AND deleted_at IS NULL',[input.tenantId,input.subjectId,targetId])).rows[0]
      :(await client.query('SELECT offering_id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[input.tenantId,input.subjectId,targetId])).rows[0];
    if(!target||target.offering_id!==input.offeringId)throw Object.assign(new Error('El consumidor pertenece a otra edición académica.'),{status:409,code:'KNOWLEDGE_CONSUMER_SCOPE_MISMATCH'});
  }
  if(!targetId&&input.purpose!=='PRIVATE_REFERENCE'){
    const privateBinding=(await client.query(`SELECT 1 FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3
      AND binding_type='REFERENCE' AND use_purpose='PRIVATE_REFERENCE' LIMIT 1`,[input.tenantId,input.subjectId,input.sourceId])).rowCount;
    if(privateBinding)throw Object.assign(new Error('Una fuente privada no se puede compartir con toda la edición.'),{status:409,code:'PRIVATE_SOURCE_CANNOT_BE_SHARED'});
  }
  const identity=`${input.tenantId}:${input.subjectId}:${input.sourceId}:${input.offeringId}:${input.draftId||''}:${input.tutorProfileId||''}:${input.purpose}`;
  const id=`ksb_offer_${crypto.createHash('sha256').update(identity).digest('hex').slice(0,32)}`;
  const conflictTarget=input.draftId
    ?`(tenant_id,subject_id,source_id,draft_id,binding_type,(COALESCE(offering_id,''))) WHERE draft_id IS NOT NULL`
    :input.tutorProfileId
      ?`(tenant_id,subject_id,source_id,tutor_profile_id,binding_type,(COALESCE(offering_id,''))) WHERE tutor_profile_id IS NOT NULL`
      :`(tenant_id,subject_id,source_id,offering_id) WHERE binding_type='REFERENCE' AND offering_id IS NOT NULL AND tutor_profile_id IS NULL AND draft_id IS NULL`;
  await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,offering_id,pinned_content_hash,binding_status,
      draft_id,tutor_profile_id,binding_type,use_purpose,created_by,created_at)
    VALUES($1,$2,$3,$4,$5,$6,'ACTIVE',$7,$8,'REFERENCE',$9,$10,$11)
    ON CONFLICT ${conflictTarget} DO UPDATE SET binding_status='ACTIVE',pinned_content_hash=EXCLUDED.pinned_content_hash,use_purpose=EXCLUDED.use_purpose,
      created_by=EXCLUDED.created_by,created_at=EXCLUDED.created_at`,
    [id,input.tenantId,input.subjectId,input.sourceId,input.offeringId,source.content_hash.trim(),input.draftId||null,input.tutorProfileId||null,input.purpose,input.actorId||null,Date.now()]);
  return {id,contentHash:source.content_hash.trim(),offeringId:input.offeringId};
}

export class PgKnowledgeRepository implements KnowledgeRepository {
  constructor(private readonly pool: pg.Pool) {}

  private sourceFromRow(row: any): KnowledgeSourceDto {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      subjectId: row.subject_id,
      tutorProfileId: row.tutor_profile_id,
      ownerDraftId: row.owner_draft_id ?? undefined,
      sourceStatus: row.source_status ?? 'ACTIVE',
      contentHash: row.content_hash?.trim() || undefined,
      pipelineVersion: row.pipeline_version ?? undefined,
      fileId: row.file_id ?? undefined,
      supersedesSourceId: row.supersedes_source_id ?? undefined,
      createdBy: row.created_by ?? undefined,
      verifiedBy: row.verified_by ?? undefined,
      verifiedAt: row.verified_at == null ? undefined : Number(row.verified_at),
      createdAt: row.created_at == null ? undefined : Number(row.created_at),
      title: row.title,
      type: row.type,
      reference: row.reference,
      verified: Boolean(row.verified)
    };
  }

  private chunkFromRow(row: any): KnowledgeChunkRecord {
    return {
      id: row.id,
      tenantId: row.tenant_id,
      sourceId: row.source_id,
      chunkIndex: row.chunk_index,
      title: row.title,
      content: row.content,
      tokenCount: row.token_count,
      createdAt: Number(row.created_at),
      pageStart:row.page_start??undefined,pageEnd:row.page_end??undefined
    };
  }

  // ================= Fuentes =================
  async saveSource(source: KnowledgeSourceDto): Promise<void> {
    await withTenant(this.pool, source.tenantId, async (client) => {
      const profile = await client.query(
        source.tutorProfileId
          ? `SELECT id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`
          : `SELECT id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND is_default=TRUE ORDER BY id LIMIT 1`,
        source.tutorProfileId
          ? [source.tenantId, source.subjectId, source.tutorProfileId]
          : [source.tenantId, source.subjectId]
      );
      const tutorProfileId = profile.rows[0]?.id;
      if (!tutorProfileId) throw new Error('No se encontró el perfil de tutor autorizado para guardar la fuente.');
      const inserted = await client.query(
        `INSERT INTO knowledge_sources (
          id, tenant_id, subject_id, tutor_profile_id, title, type, reference, verified
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (id) DO NOTHING RETURNING id;`,
        [
          source.id,
          source.tenantId,
          source.subjectId,
          tutorProfileId,
          source.title,
          source.type,
          source.reference,
          source.verified
        ]
      );
      if (!inserted.rowCount) {
        const existing=(await client.query(
          'SELECT subject_id,tutor_profile_id,title,type,reference,verified FROM knowledge_sources WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [source.tenantId,source.id]
        )).rows[0];
        if (!existing || existing.subject_id!==source.subjectId || existing.tutor_profile_id!==tutorProfileId
          || existing.title!==source.title || existing.type!==source.type || existing.reference!==source.reference
          || Boolean(existing.verified)!==Boolean(source.verified)) {
          throw Object.assign(new Error('El identificador de la fuente ya está vinculado a otro contenido o contexto.'),{status:409,code:'DOCUMENT_SOURCE_CONTEXT_CONFLICT'});
        }
      }
      await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,binding_type,created_at)
        VALUES($1,$2,$3,$4,$5,'OWNER',$6) ON CONFLICT DO NOTHING;`,[`ksb_owner_${crypto.createHash('sha256').update(source.id).digest('hex').slice(0,32)}`,source.tenantId,source.subjectId,source.id,tutorProfileId,Date.now()]);
    });
  }

  /** Persist one source and its complete chunk manifest without moving identifiers across subjects. */
  async saveSourceWithChunks(
    source: KnowledgeSourceDto,
    chunks: KnowledgeChunkRecord[],
    selection?: { referenceDraftId?: string; referenceTutorProfileId?: string; referenceOfferingId?:string; usePurpose?: 'AUTHORING_GUIDANCE' | 'COURSE_CONTENT' | 'CASE' | 'PRIVATE_REFERENCE' }
  ): Promise<{ reused: boolean; chunkCount: number }> {
    if (!chunks.length || chunks.some((chunk, index) => chunk.tenantId !== source.tenantId || chunk.sourceId !== source.id || chunk.chunkIndex !== index)) {
      throw Object.assign(new Error('Los fragmentos del documento no forman una secuencia completa.'), { status: 422, code: 'DOCUMENT_CHUNKS_INVALID' });
    }
    return withTenant(this.pool, source.tenantId, async client => {
      if (source.tutorProfileId && source.ownerDraftId) {
        throw Object.assign(new Error('La procedencia heredada no puede señalar simultáneamente un tutor y un taller.'), { status: 422, code: 'DOCUMENT_SOURCE_OWNER_INVALID' });
      }
      const owner = source.ownerDraftId
        ? (await client.query(`SELECT id,offering_id FROM workshop_drafts WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 AND deleted_at IS NULL`,
          [source.tenantId, source.subjectId, source.ownerDraftId])).rows[0]
        : source.tutorProfileId ? (await client.query(
          `SELECT id,offering_id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`,
          [source.tenantId, source.subjectId, source.tutorProfileId]
        )).rows[0] : { id: null };
      const tutorProfileId = source.ownerDraftId || !source.tutorProfileId ? null : owner?.id;
      const ownerDraftId = source.ownerDraftId || null;
      if (!owner) throw Object.assign(new Error(source.ownerDraftId
        ? 'No se encontró el borrador autorizado para asociar el documento.'
        : 'No se encontró el perfil autorizado para asociar el documento.'), { status: 422, code: source.ownerDraftId ? 'DOCUMENT_DRAFT_UNAVAILABLE' : 'DOCUMENT_PROFILE_UNAVAILABLE' });

      const inserted = await client.query(
        `INSERT INTO knowledge_sources(id,tenant_id,subject_id,tutor_profile_id,owner_draft_id,title,type,reference,verified,source_status,content_hash,pipeline_version,file_id,supersedes_source_id,created_by,verified_by,verified_at,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) ON CONFLICT DO NOTHING RETURNING id`,
        [source.id, source.tenantId, source.subjectId, tutorProfileId, ownerDraftId, source.title, source.type, source.reference, source.verified,
          source.sourceStatus || 'ACTIVE', source.contentHash || null, source.pipelineVersion || 'course-v1', source.fileId || null, source.supersedesSourceId || null,
          source.createdBy||null,source.verifiedBy||null,source.verifiedAt||null,source.createdAt||Date.now()]
      );
      const existing = (await client.query(
        'SELECT subject_id,tutor_profile_id,owner_draft_id,title,type,reference,verified,source_status,content_hash,file_id FROM knowledge_sources WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
        [source.tenantId, source.id]
      )).rows[0];
      if (!existing || existing.subject_id !== source.subjectId
        || (source.contentHash
          ? existing.content_hash?.trim() !== source.contentHash
          : (existing.title !== source.title || existing.type !== source.type || existing.reference !== source.reference))
        || Boolean(existing.verified) !== Boolean(source.verified)) {
        throw Object.assign(new Error('La referencia del documento ya está asociada a otro contexto. Se conservó la asociación existente.'), { status: 409, code: 'DOCUMENT_SOURCE_CONTEXT_CONFLICT' });
      }
      if(source.fileId&&!existing.file_id){
        await client.query('UPDATE knowledge_sources SET file_id=$3 WHERE tenant_id=$1 AND id=$2 AND file_id IS NULL',[source.tenantId,source.id,source.fileId]);
        existing.file_id=source.fileId;
      }
      if (existing.source_status !== 'ACTIVE') {
        throw Object.assign(new Error('Esta fuente del curso está archivada. Restaúrala antes de asociarla.'), { status: 409, code: 'DOCUMENT_SOURCE_ARCHIVED' });
      }
      if ((tutorProfileId || ownerDraftId) && existing.tutor_profile_id === tutorProfileId && existing.owner_draft_id === ownerDraftId) {
        await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,draft_id,binding_type,created_at)
          VALUES($1,$2,$3,$4,$5,$6,'OWNER',$7) ON CONFLICT DO NOTHING;`,[`ksb_owner_${crypto.createHash('sha256').update(source.id).digest('hex').slice(0,32)}`,source.tenantId,source.subjectId,source.id,tutorProfileId,ownerDraftId,Date.now()]);
      }
      if (source.ownerDraftId) {
        if(owner.offering_id){
          await bindKnowledgeSourceToOffering(client,{tenantId:source.tenantId,subjectId:source.subjectId,sourceId:source.id,offeringId:owner.offering_id,
            draftId:source.ownerDraftId,purpose:'COURSE_CONTENT',actorId:source.createdBy||undefined});
        }else{
          const referenceId=`ksb_ref_${crypto.createHash('sha256').update(`${source.id}:${source.ownerDraftId}`).digest('hex').slice(0,32)}`;
          await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,draft_id,binding_type,created_by,created_at)
            VALUES($1,$2,$3,$4,$5,'REFERENCE',$6,$7) ON CONFLICT DO NOTHING;`,[referenceId,source.tenantId,source.subjectId,source.id,source.ownerDraftId,source.createdBy||null,Date.now()]);
        }
      }
      if (selection?.referenceDraftId || selection?.referenceTutorProfileId) {
        if (selection.referenceDraftId && selection.referenceTutorProfileId) {
          throw Object.assign(new Error('Una fuente se vincula a un taller o tutor por referencia, no a ambos a la vez.'), { status: 422, code: 'DOCUMENT_SOURCE_REFERENCE_INVALID' });
        }
        const targetId=selection.referenceDraftId || selection.referenceTutorProfileId!;
        const targetKind=selection.referenceDraftId?'draft':'tutor';
        const target=selection.referenceDraftId
          ? (await client.query(`SELECT id,offering_id FROM workshop_drafts WHERE tenant_id=$1 AND subject_id=$2 AND id=$3 AND deleted_at IS NULL`,[source.tenantId,source.subjectId,targetId])).rows[0]
          : (await client.query(`SELECT id,offering_id FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3`,[source.tenantId,source.subjectId,targetId])).rows[0];
        if(!target)throw Object.assign(new Error('No se encontró el consumidor autorizado de esta fuente.'),{status:422,code:'DOCUMENT_SOURCE_REFERENCE_INVALID'});
        const offeringId=selection.referenceOfferingId||target.offering_id||undefined;
        if(offeringId){
          await bindKnowledgeSourceToOffering(client,{tenantId:source.tenantId,subjectId:source.subjectId,sourceId:source.id,offeringId,
            draftId:selection.referenceDraftId,tutorProfileId:selection.referenceTutorProfileId,purpose:selection.usePurpose||'COURSE_CONTENT',actorId:source.createdBy||undefined});
        }else{
          const referenceId=`ksb_ref_${crypto.createHash('sha256').update(`${source.id}:${targetKind}:${targetId}`).digest('hex').slice(0,32)}`;
          await client.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,draft_id,tutor_profile_id,binding_type,use_purpose,created_by,created_at)
            VALUES($1,$2,$3,$4,$5,$6,'REFERENCE',$7,$8,$9) ON CONFLICT DO NOTHING;`,[
            referenceId,source.tenantId,source.subjectId,source.id,selection.referenceDraftId||null,selection.referenceTutorProfileId||null,
            selection.usePurpose||'COURSE_CONTENT',source.createdBy||null,Date.now()
          ]);
        }
        if(offeringId&&['COURSE_CONTENT','CASE'].includes(selection.usePurpose||'COURSE_CONTENT'))
          await bindKnowledgeSourceToOffering(client,{tenantId:source.tenantId,subjectId:source.subjectId,sourceId:source.id,offeringId,
            purpose:selection.usePurpose||'COURSE_CONTENT',actorId:source.createdBy||undefined});
      }

      if(selection?.referenceOfferingId&&!selection.referenceDraftId&&!selection.referenceTutorProfileId)
        await bindKnowledgeSourceToOffering(client,{tenantId:source.tenantId,subjectId:source.subjectId,sourceId:source.id,
          offeringId:selection.referenceOfferingId,purpose:selection.usePurpose||'COURSE_CONTENT',actorId:source.createdBy||undefined});

      for (const chunk of chunks) {
        await client.query(
          `INSERT INTO knowledge_chunks(id,tenant_id,source_id,chunk_index,title,content,token_count,created_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT(tenant_id,id) DO NOTHING`,
          [chunk.id, chunk.tenantId, chunk.sourceId, chunk.chunkIndex, chunk.title, chunk.content, chunk.tokenCount, chunk.createdAt]
        );
      }
      const persisted = (await client.query(
        'SELECT id,source_id,chunk_index,title,content,token_count FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index,id',
        [source.tenantId, source.id]
      )).rows;
      const complete = persisted.length === chunks.length && chunks.every((chunk, index) => {
        const row = persisted[index];
        return row && row.id === chunk.id && row.source_id === source.id && Number(row.chunk_index) === index
          && row.title === chunk.title && row.content === chunk.content && Number(row.token_count) === chunk.tokenCount;
      });
      if (!complete) throw Object.assign(new Error('La indexación existente no coincide con el documento; no se cambió su asociación.'), { status: 409, code: 'DOCUMENT_CHUNKS_CONTEXT_CONFLICT' });
      return { reused: inserted.rowCount === 0, chunkCount: persisted.length };
    });
  }

  async findSourceById(tenantId: string, id: string): Promise<KnowledgeSourceDto | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM knowledge_sources WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.sourceFromRow(res.rows[0]);
    });
  }

  async listSourcesBySubject(tenantId: string, subjectId: string): Promise<KnowledgeSourceDto[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM knowledge_sources WHERE tenant_id = $1 AND subject_id = $2 ORDER BY title ASC;',
        [tenantId, subjectId]
      );
      return res.rows.map((r) => this.sourceFromRow(r));
    });
  }

  // ================= Chunks =================
  async saveChunk(chunk: KnowledgeChunkRecord): Promise<void> {
    await withTenant(this.pool, chunk.tenantId, async (client) => {
      const inserted=await client.query(
        `INSERT INTO knowledge_chunks (
          id, tenant_id, source_id, chunk_index, title, content, token_count, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (tenant_id, id) DO NOTHING RETURNING id;`,
        [
          chunk.id,
          chunk.tenantId,
          chunk.sourceId,
          chunk.chunkIndex,
          chunk.title,
          chunk.content,
          chunk.tokenCount,
          chunk.createdAt
        ]
      );
      if (!inserted.rowCount) {
        const existing=(await client.query(
          'SELECT source_id,chunk_index,title,content,token_count FROM knowledge_chunks WHERE tenant_id=$1 AND id=$2 FOR UPDATE',
          [chunk.tenantId,chunk.id]
        )).rows[0];
        if (!existing || existing.source_id!==chunk.sourceId || Number(existing.chunk_index)!==Number(chunk.chunkIndex)
          || existing.title!==chunk.title || existing.content!==chunk.content || Number(existing.token_count)!==Number(chunk.tokenCount)) {
          throw Object.assign(new Error('El fragmento ya está vinculado a otra fuente o versión.'),{status:409,code:'DOCUMENT_CHUNK_CONTEXT_CONFLICT'});
        }
      }
    });
  }

  async findChunkById(tenantId: string, id: string): Promise<KnowledgeChunkRecord | null> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM knowledge_chunks WHERE tenant_id = $1 AND id = $2;',
        [tenantId, id]
      );
      if (res.rows.length === 0) return null;
      return this.chunkFromRow(res.rows[0]);
    });
  }

  async listChunksBySource(tenantId: string, sourceId: string): Promise<KnowledgeChunkRecord[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const res = await client.query(
        'SELECT * FROM knowledge_chunks WHERE tenant_id = $1 AND source_id = $2 ORDER BY chunk_index ASC;',
        [tenantId, sourceId]
      );
      return res.rows.map((r) => this.chunkFromRow(r));
    });
  }

  // ================= Búsqueda Full Text (tsvector en español) =================
  async searchChunks(
    tenantId: string,
    query: string,
    options?: { verifiedOnly?: boolean; limit?: number; subjectId?: string; sourceIds?: string[] }
  ): Promise<KnowledgeSearchItem[]> {
    return withTenant(this.pool, tenantId, async (client) => {
      const verifiedOnly = options?.verifiedOnly ?? false;
      const limit = options?.limit ?? 10;

      const res = await client.query(
        `SELECT c.id, c.source_id, c.title, c.content, c.page_start, c.page_end, s.verified,
                ts_rank(c.search_vector, plainto_tsquery('spanish', $2)) AS rank
         FROM knowledge_chunks c
         JOIN knowledge_sources s ON s.id = c.source_id AND s.tenant_id = c.tenant_id
         WHERE c.tenant_id = $1
           AND ($3 = false OR s.verified = true)
           AND s.source_status = 'ACTIVE'
           AND ($5::text IS NULL OR s.subject_id = $5)
           AND ($6::text[] IS NULL OR s.id = ANY($6))
           AND c.search_vector @@ plainto_tsquery('spanish', $2)
         ORDER BY rank DESC
         LIMIT $4;`,
        [tenantId, query, verifiedOnly, limit, options?.subjectId || null, options?.sourceIds ?? null]
      );

      return res.rows.map((r) => ({
        id: r.id,
        sourceId: r.source_id,
        title: r.title,
        content: r.content,
        verified: Boolean(r.verified),
        rank: Number(r.rank),pageStart:r.page_start??undefined,pageEnd:r.page_end??undefined
      }));
    });
  }

  async deleteSource(tenantId: string, id: string): Promise<void> {
    await withTenant(this.pool, tenantId, async (client) => {
      await client.query('DELETE FROM knowledge_chunks WHERE tenant_id = $1 AND source_id = $2;', [tenantId, id]);
      await client.query('DELETE FROM knowledge_sources WHERE tenant_id = $1 AND id = $2;', [tenantId, id]);
    });
  }
}
