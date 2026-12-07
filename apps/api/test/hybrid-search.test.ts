import test from 'node:test';
import assert from 'node:assert/strict';
import { HybridSearchService, fuseRanks, selectContext, eligibleChunk, buildEmbeddingQueryCacheKey } from '../src/application/knowledge/hybrid-search.js';
import { validateVector, hashText } from '../src/application/knowledge/embedding-client.js';
import { RetrievalPolicySchema } from '../src/application/knowledge/retrieval-policy.js';
const chunk=(id:string,content=id)=>({id,sourceId:'source',sourceTitle:'Source',title:id,content,verified:true,score:0});
test('pending-source lexical evidence survives mixed coverage without admitting every OR match',()=>{
 const coverage={readySourceIds:['old'],pendingSourceIds:['source'],revision:'v1',totalChunks:1};
 assert.equal(eligibleChunk({...chunk('new'),lexicalCoverage:1/3},true,coverage),true);
 assert.equal(eligibleChunk({...chunk('noise'),lexicalCoverage:0.05},true,coverage),false);
 assert.equal(eligibleChunk({...chunk('old'),sourceId:'old',lexicalCoverage:1/3},true,coverage),false);
 assert.equal(eligibleChunk({...chunk('old'),sourceId:'old',lexicalMatch:true},true,coverage),true);
});
test('RRF rewards agreement without comparing incompatible raw scores',()=>{
 const result=fuseRanks([{...chunk('a'),score:900},chunk('b')],[{...chunk('b'),score:.9},chunk('c')]);
 assert.equal(result[0].id,'b');assert.equal(result[0].score,1/62+1/61);
 assert.equal(fuseRanks([chunk('a'),chunk('a')],[])[0].score,1/61);
});
test('context budget bounds and deduplicates without rewriting evidence',()=>{
 const long='Una evidencia verificable. '.repeat(120);
 const result=selectContext([chunk('a',long),chunk('b',long),{...chunk('c','Otra fuente.'),sourceId:'other'}],3,500);
 assert.ok(result.length<=3);assert.ok(result.reduce((n,c)=>n+c.content.length+160,0)<=1660);
 assert.equal(result[0].content,long.slice(0,1500));assert.ok(!result.some(c=>c.id==='b'));
});
test('embeddings reject dimensions, NaN and non-normalized vectors',()=>{
 assert.throws(()=>validateVector([1]));assert.throws(()=>validateVector(Array(384).fill(1)));
 assert.throws(()=>validateVector([NaN,...Array(383).fill(0)]));assert.equal(validateVector([1,...Array(383).fill(0)]).length,384);
 assert.notEqual(hashText('query: hola'),hashText('passage: hola'));
});
test('retrieval has separate bounded policy and lexical backward compatibility',()=>{
 assert.equal(RetrievalPolicySchema.parse({}).strategy,'LEXICAL_V1');
 assert.throws(()=>RetrievalPolicySchema.parse({deadlineMs:45000}));
 assert.throws(()=>RetrievalPolicySchema.parse({maxChunks:100}));
 assert.throws(()=>RetrievalPolicySchema.parse({knowledgeMode:'HYBRID'}));
});

test('embedding query cache is isolated by offering and consumer scope',()=>{
 const base={tenantId:'tenant',subjectId:'course',sourceIds:['source'],purpose:'TUTOR' as const,actorId:'actor'};
 const key=buildEmbeddingQueryCacheKey({...base,offeringId:'offer-a'},'contenido compartido');
 assert.notEqual(key,buildEmbeddingQueryCacheKey({...base,offeringId:'offer-b'},'contenido compartido'));
 assert.notEqual(key,buildEmbeddingQueryCacheKey({...base,offeringId:'offer-a',tutorProfileId:'tutor-b'},'contenido compartido'));
 assert.notEqual(key,buildEmbeddingQueryCacheKey({...base,offeringId:'offer-a',sourceIds:['other-source']},'contenido compartido'));
 assert.equal(key,buildEmbeddingQueryCacheKey({...base,offeringId:'offer-a'},'contenido compartido'));
});

test('underfilled filtered ANN verifies the exact allowed subset before reporting absence',async()=>{
 for(const outcome of ['found','absent','timeout']){
  const reads:string[]=[];
  const pool={connect:async()=>({release(){},query:async(sql:string,args:any[]=[])=>{
   if(sql.includes('SELECT s.id FROM knowledge_sources'))return {rows:[{id:'allowed'}]};
   if(sql.includes('LEFT JOIN knowledge_embedding_runs'))return {rows:[{id:'allowed',status:'READY',total_chunks:100000}]};
   if(sql.includes('to_regclass'))return {rows:[{ready:true}]};
   if(sql.includes('WITH neighbors')||sql.includes('WITH distances')){
    assert.deepEqual(args.slice(0,3),['tenant','course',['allowed']]);
    if(sql.includes('WITH neighbors')){reads.push('ann');return {rows:[]};}
    reads.push('exact');
    if(outcome==='timeout')throw Object.assign(Error('query cancelled'),{code:'57014'});
    return {rows:outcome==='absent'?[]:[{id:'evidence',source_id:'allowed',source_title:'Approved',title:'Evidence',content:'Relevant evidence',similarity:.95,start_offset:0,end_offset:17}]};
   }
   return {rows:[]};
  }})};
  const embeddings={prepare:async()=>[{text:'query',tokenCount:1}],embed:async()=>[[1,...Array(383).fill(0)]]};
  const result=await new HybridSearchService(pool as any,embeddings).search({tenantId:'tenant',subjectId:'course',sourceIds:['allowed'],purpose:'TUTOR'},outcome,RetrievalPolicySchema.parse({strategy:'HYBRID_V1'}));
  assert.deepEqual(reads,['ann','exact']);
  assert.equal(result.reason,outcome==='found'?'MATCH':outcome==='absent'?'NO_EVIDENCE':'SEMANTIC_UNAVAILABLE');
  assert.equal(result.chunks.length,outcome==='found'?1:0);
 }
});
