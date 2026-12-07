import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { OutboxService } from '../../jobs/outbox.js';
import { EMBEDDING_PROFILE, hashText, LocalEmbeddingClient, validateVector, type EmbeddingPort } from './embedding-client.js';

export async function queueEmbeddingSource(c:pg.PoolClient,tenantId:string,subjectId:string,sourceId:string,force=false){
  const source=(await c.query('SELECT verified FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[tenantId,subjectId,sourceId])).rows[0];
  if(!source?.verified)throw Object.assign(new Error('La fuente debe estar confirmada antes de indexar.'),{status:422,code:'SOURCE_NOT_VERIFIED'});
  const result=await c.query(`INSERT INTO knowledge_embedding_runs(tenant_id,subject_id,source_id,profile_id,updated_at)
    VALUES($1,$2,$3,$4,$5) ON CONFLICT(tenant_id,subject_id,source_id,profile_id) DO UPDATE SET status='QUEUED',error_code=NULL,updated_at=$5
    WHERE knowledge_embedding_runs.status IN ('FAILED','PAUSED','CANCELLED') OR ($6 AND knowledge_embedding_runs.status='READY') RETURNING source_id`,
    [tenantId,subjectId,sourceId,EMBEDDING_PROFILE,Date.now(),force]);
  if(result.rowCount)await OutboxService.add(c,{tenantId,eventType:'knowledge_embedding',payload:{tenantId,subjectId,sourceId,profileId:EMBEDDING_PROFILE}});
  return {queued:Boolean(result.rowCount),sourceId};
}

/** Durable per-source work. All inference takes place outside database transactions. */
export class EmbeddingIndexService {
  constructor(private pool:pg.Pool,private embeddings:EmbeddingPort=new LocalEmbeddingClient()){}
  async run(tenantId:string,subjectId:string,sourceId:string){
    const profile=EMBEDDING_PROFILE,lease=crypto.randomUUID();
    const claimed=await withTenant(this.pool,tenantId,async c=>{
      const row=(await c.query(`UPDATE knowledge_embedding_runs SET status='RUNNING',lease_token=$5,lease_until=$6,error_code=NULL,updated_at=$7
        WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND
          (status IN ('QUEUED','FAILED') OR (status='RUNNING' AND lease_until<$7)) RETURNING *`,
        [tenantId,subjectId,sourceId,profile,lease,Date.now()+120000,Date.now()])).rows[0];
      if(!row)return null;
      const manifest=(await c.query(`SELECT count(*)::int AS total,md5(string_agg(id||':'||md5(content),',' ORDER BY chunk_index,id)) AS hash
        FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2`,[tenantId,sourceId])).rows[0];
      if(!manifest.total)throw new Error('EMBEDDING_SOURCE_EMPTY');
      const resume=row.manifest_hash===manifest.hash?Number(row.completed_chunks):0;
      await c.query(`UPDATE knowledge_embedding_runs SET manifest_hash=$5,total_chunks=$6,completed_chunks=$7
        WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4`,[tenantId,subjectId,sourceId,profile,manifest.hash,manifest.total,resume]);
      return {...manifest,resume};
    });
    if(!claimed){const row=await withTenant(this.pool,tenantId,async c=>(await c.query('SELECT status FROM knowledge_embedding_runs WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4',[tenantId,subjectId,sourceId,profile])).rows[0]);return {status:row?.status||'NOT_FOUND',retryable:row?.status==='RUNNING'};}
    let completed=claimed.resume;
    try{
      for(let offset=completed;offset<claimed.total;offset+=32){
        const chunks=await withTenant(this.pool,tenantId,async c=>(await c.query(`SELECT id,content FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index,id LIMIT 32 OFFSET $3`,[tenantId,sourceId,offset])).rows);
        for(const chunk of chunks){
          const windows=await this.embeddings.prepare(chunk.content,'passage');
          for(let start=0;start<windows.length;start+=16){
            const batch=windows.slice(start,start+16).map((w,i)=>({...w,index:start+i,hash:hashText(w.text)}));
            const existing=new Set(await withTenant(this.pool,tenantId,async c=>(await c.query(`SELECT input_hash FROM knowledge_embedding_vectors WHERE tenant_id=$1 AND subject_id=$2 AND profile_id=$3 AND input_hash=ANY($4::text[])`,[tenantId,subjectId,profile,batch.map(w=>w.hash)])).rows.map(r=>r.input_hash)));
            const missing=[...new Map(batch.filter(w=>!existing.has(w.hash)).map(w=>[w.hash,w])).values()];
            const vectors=missing.length?await this.embeddings.embed(missing.map(w=>w.text),'passage'):[];
            if(vectors.length!==missing.length)throw new Error('EMBEDDING_BATCH_INCOMPLETE');
            vectors.forEach(validateVector);
            await withTenant(this.pool,tenantId,async c=>{
              const valid=(await c.query(`UPDATE knowledge_embedding_runs SET lease_until=$6,updated_at=$7 WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND lease_token=$5 AND status='RUNNING' RETURNING source_id`,[tenantId,subjectId,sourceId,profile,lease,Date.now()+120000,Date.now()])).rowCount;
              if(!valid)throw new Error('EMBEDDING_LEASE_LOST');
              for(let i=0;i<missing.length;i++){
                const key=[tenantId,subjectId,profile,missing[i].hash];
                await c.query('INSERT INTO knowledge_embedding_artifacts VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',[...key,Date.now()]);
                await c.query('INSERT INTO knowledge_embedding_vectors VALUES($1,$2,$3,$4,$5::vector) ON CONFLICT DO NOTHING',[...key,JSON.stringify(vectors[i])]);
              }
              for(const w of batch)await c.query(`INSERT INTO knowledge_chunk_embeddings(tenant_id,subject_id,source_id,chunk_id,profile_id,window_index,start_offset,end_offset,chunk_hash,input_hash)
                VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,chunk_id,profile_id,window_index) DO UPDATE
                SET start_offset=excluded.start_offset,end_offset=excluded.end_offset,chunk_hash=excluded.chunk_hash,input_hash=excluded.input_hash`,
                [tenantId,subjectId,sourceId,chunk.id,profile,w.index,w.start,w.end,hashText(chunk.content),w.hash]);
            });
          }
          completed++;
          await withTenant(this.pool,tenantId,async c=>{
            await c.query('DELETE FROM knowledge_chunk_embeddings WHERE tenant_id=$1 AND chunk_id=$2 AND profile_id=$3 AND window_index>=$4',[tenantId,chunk.id,profile,windows.length]);
            await c.query(`UPDATE knowledge_embedding_runs SET completed_chunks=$6 WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND lease_token=$5 AND status='RUNNING'`,[tenantId,subjectId,sourceId,profile,lease,completed]);
          });
        }
      }
      await withTenant(this.pool,tenantId,async c=>{
        const check=(await c.query(`SELECT count(*)::int AS total,md5(string_agg(id||':'||md5(content),',' ORDER BY chunk_index,id)) AS hash FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2`,[tenantId,sourceId])).rows[0];
        if(check.hash!==claimed.hash||check.total!==completed)throw new Error('EMBEDDING_MANIFEST_CHANGED');
        const result=await c.query(`UPDATE knowledge_embedding_runs SET status='READY',lease_token=NULL,lease_until=NULL,updated_at=$6
          WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND lease_token=$5 AND status='RUNNING' AND total_chunks=completed_chunks RETURNING source_id`,[tenantId,subjectId,sourceId,profile,lease,Date.now()]);
        if(!result.rowCount)throw new Error('EMBEDDING_LEASE_LOST');
      });
      return {status:'READY',completed};
    }catch(error:any){
      const code=String(error?.message||'EMBEDDING_FAILED').match(/^EMBEDDING_[A-Z0-9_]+$/)?.[0]||'EMBEDDING_UNAVAILABLE';
      await withTenant(this.pool,tenantId,async c=>{await c.query(`UPDATE knowledge_embedding_runs SET status='FAILED',error_code=$6,lease_token=NULL,lease_until=NULL,updated_at=$7
        WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND profile_id=$4 AND lease_token=$5 AND status='RUNNING'`,[tenantId,subjectId,sourceId,profile,lease,code,Date.now()]);});
      throw Object.assign(new Error(code),{code});
    }
  }
}
