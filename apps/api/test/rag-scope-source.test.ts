import test from 'node:test';
import assert from 'node:assert/strict';
import { RagService } from '../src/application/rag.js';

test('AI_ONLY no adquiere conexión ni consulta fuentes', async () => {
  const service = new RagService({connect: async () => { throw Error('No database access permitted'); }} as any);
  const result = await service.retrieve({tenantId:'tenant',workshopVersion:{subjectId:'subject',config:{knowledgeMode:'AI_ONLY',knowledgeSourceIds:['source']}},query:'consulta'});
  assert.deepEqual(result.retrieved, []);
  assert.equal(result.knowledgeMode, 'AI_ONLY');
});
test('STRICT_DOCS sin fuentes autorizadas rehúsa antes de buscar', async () => {
  const service = new RagService({connect: async () => { throw Error('No database access permitted'); }} as any);
  const result = await service.retrieve({tenantId:'tenant',workshopVersion:{subjectId:'subject',config:{knowledgeMode:'STRICT_DOCS',knowledgeSourceIds:[]}},query:'consulta'});
  assert.equal(result.isBlockedByStrictDocs, true);
});
test('FTS y fallback SQL limitan tenant, asignatura y lista docente de fuentes', async () => {
  const queries: Array<{sql:string,params:any[]}> = [];
  const client = {release(){},async query(sql:string,params:any[]=[]){queries.push({sql,params});
    return sql.includes('SELECT s.id FROM knowledge_sources s')?{rows:[{id:'allowed'}],rowCount:1}:{rows:[],rowCount:0};}};
  const oldHybrid=process.env.KNOWLEDGE_HYBRID_ENABLED;process.env.KNOWLEDGE_HYBRID_ENABLED='false';
  const service = new RagService({connect:async()=>client} as any);
  try{await service.retrieve({tenantId:'tenant',workshopVersion:{subjectId:'subject',config:{knowledgeMode:'HYBRID',knowledgeSourceIds:['allowed']}},query:'consulta'});}
  finally{if(oldHybrid===undefined)delete process.env.KNOWLEDGE_HYBRID_ENABLED;else process.env.KNOWLEDGE_HYBRID_ENABLED=oldHybrid;}
  const searches = queries.filter(q=>q.sql.includes('FROM knowledge_chunks'));
  assert.equal(searches.length,2);
  for (const q of searches) {
    assert.match(q.sql,/subject_id/);
    assert.match(q.sql,/ANY\(/);
    assert.ok(q.params.includes('tenant'));
    assert.ok(q.params.includes('subject'));
    assert.ok(q.params.some(p=>Array.isArray(p)&&p[0]==='allowed'));
  }
});
