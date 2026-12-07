import type pg from 'pg';
import { tokenize, corpusCoverage } from '@plataforma/agents';
import { withTenant } from '../../db/tenant-context.js';
import type { RetrievedRagChunk } from '../rag.js';
import { EMBEDDING_PROFILE, hashText, LocalEmbeddingClient, type EmbeddingPort } from './embedding-client.js';
import type { RetrievalPolicy, RetrievalPurpose } from './retrieval-policy.js';

export interface SearchScope {tenantId:string;subjectId:string;sourceIds:string[];purpose:RetrievalPurpose;actorId?:string;offeringId?:string;draftId?:string;tutorProfileId?:string;}
export type RankedChunk=RetrievedRagChunk & {similarity?:number;lexicalMatch?:boolean;lexicalCoverage?:number;startOffset?:number;endOffset?:number;};
export interface IndexCoverage { readySourceIds:string[]; pendingSourceIds:string[]; revision:string; totalChunks:number; }
export function eligibleChunk(chunk:RankedChunk,semanticAvailable:boolean,coverage:IndexCoverage){
  if(chunk.lexicalMatch||chunk.similarity!==undefined)return true;
  // A pending source cannot have a semantic score. Its lexical evidence remains
  // eligible under the same bounded rule used during a model outage.
  return (!semanticAvailable||coverage.pendingSourceIds.includes(chunk.sourceId))&&(chunk.lexicalCoverage||0)>=0.25;
}
export function fuseRanks(text:RankedChunk[],vector:RankedChunk[]):RankedChunk[]{
  const result=new Map<string,RankedChunk>();
  for(const list of [text,vector]){
    const seen=new Set<string>();let rank=0;
    for(const item of list){if(seen.has(item.id))continue;seen.add(item.id);rank++;
      const prior=result.get(item.id);
      result.set(item.id,{...item,...prior,similarity:item.similarity??prior?.similarity,lexicalMatch:!!(item.lexicalMatch||prior?.lexicalMatch),score:(prior?.score||0)+1/(60+rank)});
    }
  }
  return [...result.values()].sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
}
export function selectContext(items:RankedChunk[],maxChunks:number,tokenBudget:number){
  let remaining=tokenBudget*3; // Conservative character ceiling, not a tokenizer claim.
  const selected:RankedChunk[]=[];
  for(const item of items){
    if(selected.length>=maxChunks||remaining<150)break;
    const normalized=item.content.replace(/\s+/g,' ').trim();
    if(selected.some(p=>p.sourceId===item.sourceId&&(p.content.includes(item.content)||item.content.includes(p.content)||p.content.replace(/\s+/g,' ').includes(normalized.slice(0,Math.min(180,normalized.length))))))continue;
    const content=item.content.slice(0,remaining);
    selected.push({...item,content,endOffset:(item.startOffset||0)+content.length});remaining-=content.length+160;
  }
  return selected;
}

/** The allow-list comes from authorized persisted consumer configuration, never a chat request. */
export class KnowledgeSelectionResolver {
  constructor(private pool:pg.Pool){}
  async resolve(scope:SearchScope){
    if(!scope.sourceIds.length)return [];
    return withTenant(this.pool,scope.tenantId,async c=>{
      if(scope.offeringId){
        return (await c.query(`SELECT s.id FROM knowledge_sources s
          WHERE s.tenant_id=$1 AND s.subject_id=$2 AND s.id=ANY($3::varchar[]) AND s.verified=TRUE AND s.source_status='ACTIVE'
            AND EXISTS(SELECT 1 FROM knowledge_source_bindings b WHERE b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id AND b.source_id=s.id
              AND b.binding_type='REFERENCE' AND b.offering_id=$4 AND b.binding_status='ACTIVE' AND b.pinned_content_hash=s.content_hash
              AND ((b.draft_id IS NULL AND b.tutor_profile_id IS NULL AND b.use_purpose<>'PRIVATE_REFERENCE')
                OR (b.draft_id=$5 AND b.tutor_profile_id IS NULL)
                OR (b.tutor_profile_id=$6 AND b.draft_id IS NULL))
              AND (b.use_purpose IN ('COURSE_CONTENT','CASE') OR ($7='AUTHORING' AND b.use_purpose IN ('AUTHORING_GUIDANCE','PRIVATE_REFERENCE'))))
          ORDER BY s.id`,[scope.tenantId,scope.subjectId,scope.sourceIds,scope.offeringId,scope.draftId||null,scope.tutorProfileId||null,scope.purpose])).rows.map(r=>r.id);
      }
      const mode=(await c.query('SELECT offering_mode FROM academic_tenant_settings WHERE tenant_id=$1',[scope.tenantId])).rows[0]?.offering_mode||'LEGACY';
      if(mode==='ACTIVE')return [];
      return (await c.query(`SELECT s.id FROM knowledge_sources s
        WHERE s.tenant_id=$1 AND s.subject_id=$2 AND s.id=ANY($3::varchar[]) AND s.verified=TRUE AND s.source_status='ACTIVE'
        AND ($4='AUTHORING' OR NOT EXISTS(SELECT 1 FROM knowledge_source_bindings b WHERE b.tenant_id=s.tenant_id AND b.subject_id=s.subject_id
          AND b.source_id=s.id AND b.binding_type='REFERENCE' AND b.use_purpose='PRIVATE_REFERENCE')) ORDER BY s.id`,[scope.tenantId,scope.subjectId,scope.sourceIds,scope.purpose])).rows.map(r=>r.id);
    });
  }
  async coverage(scope:SearchScope):Promise<IndexCoverage>{
    const rows=await withTenant(this.pool,scope.tenantId,async c=>(await c.query(`SELECT s.id,r.status,r.updated_at,r.manifest_hash,r.total_chunks
      FROM knowledge_sources s LEFT JOIN knowledge_embedding_runs r ON r.tenant_id=s.tenant_id AND r.subject_id=s.subject_id AND r.source_id=s.id AND r.profile_id=$4
      WHERE s.tenant_id=$1 AND s.subject_id=$2 AND s.id=ANY($3::varchar[]) AND s.verified=TRUE AND s.source_status='ACTIVE' ORDER BY s.id`,[scope.tenantId,scope.subjectId,scope.sourceIds,EMBEDDING_PROFILE])).rows);
    return {readySourceIds:rows.filter(r=>r.status==='READY').map(r=>r.id),pendingSourceIds:rows.filter(r=>r.status!=='READY').map(r=>r.id),
      totalChunks:rows.filter(r=>r.status==='READY').reduce((n,r)=>n+Number(r.total_chunks||0),0),
      revision:hashText(JSON.stringify(rows.map(r=>[r.id,r.status||'NOT_INDEXED',r.status==='READY'?r.manifest_hash:null])))};
  }
}

const queryCache=new Map<string,{until:number;vector:number[]}>();
/** Cache identity is scoped to the authorized academic consumer, never just tenant/course/query. */
export function buildEmbeddingQueryCacheKey(scope:SearchScope,query:string){
  return hashText(JSON.stringify([scope.tenantId,scope.subjectId,scope.offeringId||'',scope.draftId||'',scope.tutorProfileId||'',scope.sourceIds,scope.actorId||'',scope.purpose,EMBEDDING_PROFILE,query]));
}
async function beforeDeadline<T>(work:Promise<T>,deadline:number):Promise<T>{
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{return await Promise.race([work,new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('EMBEDDING_DEADLINE')),Math.max(1,deadline-Date.now()));})]);}
  finally{if(timer)clearTimeout(timer);}
}
export class HybridSearchService {
  constructor(private pool:pg.Pool,private embeddings:EmbeddingPort=new LocalEmbeddingClient()){}
  async search(scope:SearchScope,query:string,policy:RetrievalPolicy){
    let timer:ReturnType<typeof setTimeout>|undefined;
    try{return await Promise.race([this.searchWithinDeadline(scope,query,policy),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error('RETRIEVAL_UNAVAILABLE')),policy.deadlineMs+50);})]);}
    finally{if(timer)clearTimeout(timer);}
  }
  private async searchWithinDeadline(scope:SearchScope,query:string,policy:RetrievalPolicy){
    const started=Date.now(),deadline=started+policy.deadlineMs;
    const timings={authorizationMs:0,lexicalSqlMs:0,embeddingMs:0,vectorSqlMs:0};
    const measure=async<T>(key:keyof typeof timings,work:()=>Promise<T>):Promise<T>=>{
      const at=Date.now();try{return await work();}finally{timings[key]=Date.now()-at;}
    };
    const signal=AbortSignal.timeout(policy.deadlineMs);
    const ids=await new KnowledgeSelectionResolver(this.pool).resolve(scope);
    if(!ids.length)return {chunks:[],mode:'HYBRID_V1',reason:'NO_AUTHORIZED_SOURCES',elapsedMs:Date.now()-started};
    const coverage=await new KnowledgeSelectionResolver(this.pool).coverage({...scope,sourceIds:ids});
    timings.authorizationMs=Date.now()-started;
    const params=[scope.tenantId,scope.subjectId,ids];
    const terms=[...new Set(tokenize(query))].slice(0,32).map(t=>t.replace(/[^a-z0-9]/g,'')).filter(Boolean);
    const lexical=measure('lexicalSqlMs',()=>withTenant(this.pool,scope.tenantId,async c=>{
      await c.query("SELECT set_config('statement_timeout',$1,true)",[String(Math.max(1,deadline-Date.now()))]);
      const rows=(await c.query(`SELECT c.id,c.source_id,s.title AS source_title,c.title,c.content,c.page_start,c.page_end,
        c.search_vector @@ plainto_tsquery('spanish',$4) AS exact,ts_rank(c.search_vector,to_tsquery('spanish',$5)) AS rank
        FROM knowledge_chunks c JOIN knowledge_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id
        WHERE c.tenant_id=$1 AND s.subject_id=$2 AND s.id=ANY($3::varchar[]) AND s.verified=TRUE AND s.source_status='ACTIVE'
          AND c.search_vector @@ to_tsquery('spanish',$5)
        ORDER BY exact DESC,rank DESC,c.id LIMIT $6`,[...params,query,terms.join(' | ')||'zzzzemptyquery',policy.candidates])).rows;
      return rows.map(r=>this.map(r,{lexicalMatch:Boolean(r.exact),lexicalCoverage:corpusCoverage([{content:r.content,tokenCount:0} as any],query)}));
    }));
    const vector=(async()=>{
      if(!coverage.readySourceIds.length)throw new Error('SEMANTIC_INDEX_PENDING');
      const key=buildEmbeddingQueryCacheKey(scope,query);
      let embedding=queryCache.get(key);let v:number[];
      if(embedding&&embedding.until>Date.now())v=embedding.vector;
      else{
        v=await measure('embeddingMs',async()=>{
          const prepared=await this.embeddings.prepare(query,'query',signal);
          const [result]=await this.embeddings.embed([prepared[0].text],'query',signal);return result;
        });
        if(queryCache.size>=256)queryCache.delete(queryCache.keys().next().value!);
        queryCache.set(key,{vector:v,until:Date.now()+900000});
      }
      return measure('vectorSqlMs',()=>withTenant(this.pool,scope.tenantId,async c=>{
        await c.query("SELECT set_config('statement_timeout',$1,true)",[String(Math.max(1,deadline-Date.now()))]);
        const ann=coverage.totalChunks>=5000&&(await c.query("SELECT to_regclass('idx_knowledge_vectors_hnsw') IS NOT NULL AS ready")).rows[0]?.ready;
        // The search frontier must cover the oversampled neighbor set. A frontier
        // of 100 lost close neighbors in the distinct 100k-vector quality test.
        if(ann){await c.query("SET LOCAL hnsw.ef_search=400");await c.query("SET LOCAL hnsw.iterative_scan='strict_order'");await c.query("SET LOCAL hnsw.max_scan_tuples=20000");}
        // Authorize before returning candidates; expensive text joins only run on
        // the final top-k. ANN is optional and never expands the source allow-list.
        const exactCandidates=`distances AS MATERIALIZED (
          SELECT e.chunk_id,e.start_offset,e.end_offset,1-(v.embedding<=>$5::vector) AS similarity
          FROM knowledge_chunk_embeddings e JOIN knowledge_embedding_vectors v USING(tenant_id,subject_id,profile_id,input_hash)
          WHERE e.tenant_id=$1 AND e.subject_id=$2 AND e.source_id=ANY($3::varchar[]) AND e.profile_id=$4
        )`;
        const candidates=ann?`neighbors AS MATERIALIZED (
          SELECT v.input_hash,v.embedding<=>$5::vector AS distance FROM knowledge_embedding_vectors v
          WHERE v.tenant_id=$1 AND v.subject_id=$2 AND v.profile_id=$4 AND EXISTS(
            SELECT 1 FROM knowledge_chunk_embeddings e WHERE e.tenant_id=$1 AND e.subject_id=$2 AND e.profile_id=$4 AND e.input_hash=v.input_hash AND e.source_id=ANY($3::varchar[]))
          ORDER BY v.embedding<=>$5::vector LIMIT ($7::int*8)
        ), distances AS MATERIALIZED (
          SELECT e.chunk_id,e.start_offset,e.end_offset,1-n.distance AS similarity FROM neighbors n JOIN knowledge_chunk_embeddings e ON e.input_hash=n.input_hash
          WHERE e.tenant_id=$1 AND e.subject_id=$2 AND e.profile_id=$4 AND e.source_id=ANY($3::varchar[])
        )`:exactCandidates;
        const sql=(candidateSql:string)=>`WITH ${candidateSql}, best AS MATERIALIZED (
          SELECT DISTINCT ON(chunk_id) chunk_id,start_offset,end_offset,similarity FROM distances
          WHERE similarity>=$6 ORDER BY chunk_id,similarity DESC,start_offset
        ), nearest AS MATERIALIZED (SELECT * FROM best ORDER BY similarity DESC,chunk_id LIMIT $7)
        SELECT c.id,c.source_id,s.title AS source_title,c.title,c.content,c.page_start,c.page_end,b.start_offset,b.end_offset,b.similarity
        FROM nearest b JOIN knowledge_chunks c ON c.tenant_id=$1 AND c.id=b.chunk_id
        JOIN knowledge_sources s ON s.tenant_id=c.tenant_id AND s.id=c.source_id AND s.subject_id=$2
        WHERE s.id=ANY($3::varchar[]) AND s.verified=TRUE AND s.source_status='ACTIVE' ORDER BY b.similarity DESC,c.id`;
        const args=[scope.tenantId,scope.subjectId,coverage.readySourceIds,EMBEDDING_PROFILE,JSON.stringify(v),policy.minimumSimilarity,policy.candidates];
        let rows=(await c.query(sql(candidates),args)).rows;
        // Selective filters can exhaust ANN's bounded scan before enough allowed
        // neighbors are found. Verify an underfilled result against the exact
        // authorized subset, within the original deadline, before claiming absence.
        if(ann&&rows.length<policy.maxChunks){
          await c.query("SELECT set_config('statement_timeout',$1,true)",[String(Math.max(1,deadline-Date.now()))]);
          rows=(await c.query(sql(exactCandidates),args)).rows;
        }
        return rows.map(r=>this.map(r,{similarity:Number(r.similarity),content:r.content.slice(r.start_offset,r.end_offset),startOffset:r.start_offset,endOffset:r.end_offset}));
      }));
    })();
    const [textResult,vectorResult]=await Promise.allSettled([beforeDeadline(lexical,deadline),beforeDeadline(vector,deadline)]);
    if(textResult.status==='rejected'&&vectorResult.status==='rejected')throw new Error('RETRIEVAL_UNAVAILABLE');
    const text=textResult.status==='fulfilled'?textResult.value:[],vectors=vectorResult.status==='fulfilled'?vectorResult.value:[];
    // Eligibility is distinct from RRF ranking and from the evaluator's confidence.
    const ranked=fuseRanks(text,vectors).filter(c=>eligibleChunk(c,vectorResult.status==='fulfilled',coverage));
    return {chunks:selectContext(ranked,policy.maxChunks,policy.contextTokens),mode:vectorResult.status==='fulfilled'?'HYBRID_V1':'LEXICAL_FALLBACK',
      technicalCode:vectorResult.status==='rejected'?String(vectorResult.reason?.code||vectorResult.reason?.message||'SEMANTIC_UNAVAILABLE').match(/^(?:EMBEDDING_[A-Z0-9_]+|SEMANTIC_INDEX_PENDING|[0-9A-Z]{5})$/)?.[0]||'SEMANTIC_UNAVAILABLE':undefined,
      reason:coverage.pendingSourceIds.length?'PARTIAL_INDEX_COVERAGE':vectorResult.status==='rejected'?'SEMANTIC_UNAVAILABLE':ranked.length?'MATCH':'NO_EVIDENCE',coverage,timings,elapsedMs:Date.now()-started};
  }
  private map(r:any,extra:Partial<RankedChunk>={}):RankedChunk{return {id:r.id,sourceId:r.source_id,sourceTitle:r.source_title,title:r.title,content:r.content,verified:true,score:0,pageStart:r.page_start??undefined,pageEnd:r.page_end??undefined,...extra};}
}
