import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { hashText } from './embedding-client.js';
import type { RankedChunk, SearchScope } from './hybrid-search.js';

/** Repeated work in one pinned session reuses retrieval, but always rechecks scope/content. */
export class RetrievalSnapshotStore {
  constructor(private pool:pg.Pool){}
  async get(scope:SearchScope,sessionKey:string,key:string,indexRevision?:string):Promise<{chunks:RankedChunk[];metadata:any}|null>{
    return withTenant(this.pool,scope.tenantId,async c=>{
      const saved=(await c.query(`SELECT references_json,metadata FROM knowledge_retrieval_snapshots
        WHERE tenant_id=$1 AND subject_id=$2 AND session_key=$3 AND query_hash=$4 AND offering_id IS NOT DISTINCT FROM $5`,
        [scope.tenantId,scope.subjectId,sessionKey,key,scope.offeringId||null])).rows[0];
      if(!saved)return null;
      // Confirmed turn replay is owned by the operation ledger. A new retrieval
      // must not reuse a degraded snapshot after previously pending sources finish.
      if(indexRevision&&saved.metadata.reason==='PARTIAL_INDEX_COVERAGE'&&saved.metadata.coverage?.revision!==indexRevision)return null;
      if(saved.metadata.reason==='SEMANTIC_UNAVAILABLE')return null;
      const chunks:RankedChunk[]=[];
      for(const ref of saved.references_json){
        if(!scope.sourceIds.includes(ref.sourceId))return null;
        const row=(await c.query(`SELECT c.content,c.title,c.page_start,c.page_end,s.title AS source_title FROM knowledge_chunks c
          JOIN knowledge_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
          WHERE c.tenant_id=$1 AND c.id=$2 AND c.source_id=$3 AND s.subject_id=$4 AND s.verified=TRUE AND s.source_status='ACTIVE'
            AND ($5::varchar IS NULL OR EXISTS(SELECT 1 FROM knowledge_source_bindings b
              WHERE b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id AND b.binding_type='REFERENCE'
                AND b.offering_id=$5 AND b.binding_status='ACTIVE' AND b.pinned_content_hash=s.content_hash
                AND ((b.draft_id IS NULL AND b.tutor_profile_id IS NULL AND b.use_purpose<>'PRIVATE_REFERENCE')
                  OR (b.draft_id=$6 AND b.tutor_profile_id IS NULL) OR (b.tutor_profile_id=$7 AND b.draft_id IS NULL))
                AND (b.use_purpose IN ('COURSE_CONTENT','CASE') OR ($8='AUTHORING' AND b.use_purpose IN ('AUTHORING_GUIDANCE','PRIVATE_REFERENCE')))))`,
          [scope.tenantId,ref.id,ref.sourceId,scope.subjectId,scope.offeringId||null,scope.draftId||null,scope.tutorProfileId||null,scope.purpose])).rows[0];
        if(!row)return null;
        const content=row.content.slice(ref.startOffset||0,ref.endOffset);
        if(hashText(content)!==ref.contentHash)return null;
        chunks.push({...ref,content,title:row.title,sourceTitle:row.source_title,pageStart:row.page_start??undefined,pageEnd:row.page_end??undefined,verified:true});
      }
      return {chunks,metadata:saved.metadata};
    });
  }
  async save(scope:SearchScope,sessionKey:string,key:string,chunks:RankedChunk[],metadata:any){
    if(!chunks.length)return; // A technical outage or pending index must not become a permanent empty result.
    const refs=chunks.map(({id,sourceId,score,startOffset=0,endOffset,content,similarity,lexicalMatch})=>({id,sourceId,score,startOffset,endOffset:endOffset??startOffset+content.length,contentHash:hashText(content),similarity,lexicalMatch}));
    await withTenant(this.pool,scope.tenantId,async c=>{await c.query(`INSERT INTO knowledge_retrieval_snapshots(tenant_id,subject_id,session_key,query_hash,references_json,metadata,created_at,offering_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8)
      ON CONFLICT(tenant_id,subject_id,session_key,query_hash) DO UPDATE SET references_json=excluded.references_json,metadata=excluded.metadata,offering_id=excluded.offering_id`,
      [scope.tenantId,scope.subjectId,sessionKey,key,JSON.stringify(refs),JSON.stringify(metadata),Date.now(),scope.offeringId||null]);});
  }
}
