import './helpers/safe-test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {RagService} from '../src/application/rag.js';
import {DataLifecycleService} from '../src/application/data-lifecycle/data-lifecycle.service.js';
import {withTestDb} from './helpers/db.js';
import {documentPdf} from './helpers/document-pdf.js';
import {DocumentIngestionService} from '../src/application/documents/document-ingestion.service.js';
import {DocumentPolicyService} from '../src/application/documents/document-policy.service.js';
import {encryptBuffer,LocalDiskBlobStore} from '../src/application/files/index.js';
import {exhaustiveChunks,exhaustiveDocumentChunks,contextualPageChunks} from '../src/application/documents/document-chunks.js';

test('Fragmentación exhaustiva: límite explícito y reconstrucción exacta',()=>{
  const text=Array.from({length:1001},(_,i)=>`MARCADOR${i} `+'x'.repeat(1990)).join('\n\n');
  const chunks=[...exhaustiveChunks(text)];assert.equal(chunks.join(''),text);assert.match(chunks.at(-1)!,/x/);
  const joined=[...contextualPageChunks('continúa aquí. '+ 'x'.repeat(5000),2,{text:'La frase de la página anterior',page:1})];
  assert.match(joined[0].content,/anterior\ncontinúa/);assert.equal(joined[0].pageStart,1);assert.equal(joined[0].pageEnd,2);
  assert.ok(joined.every(c=>c.content.length<=2000));assert.equal(joined.reduce((n,c)=>n+c.coveredCharacters,0),('continúa aquí. '+ 'x'.repeat(5000)).length);
  assert.throws(()=>exhaustiveDocumentChunks(text,'test',{maxChunks:1000}),{code:'DOCUMENT_CHUNK_LIMIT'});
});

test('Ingesta durable del curso: 292 páginas, confirmación, reintento, aislamiento y recuperación',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'daniela-pages-'));const prior=process.env.BLOB_STORAGE_PATH;process.env.BLOB_STORAGE_PATH=dir;
  try{await withTestDb(async(pool:any)=>{
    const tenantId='tenant_doc_pages',userId='doc_pages_admin',subjectId='subject_doc_pages';
    const p={tenantId,userId,role:'admin'};
    await pool.query("INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at) VALUES($1,'doc-pages','Document test','doc.test','ACTIVE',1,1)",[tenantId]);
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,'doc@test.test','Docente','admin','local','ACTIVE',1)",[userId,tenantId]);
    await pool.query("INSERT INTO faculties(id,tenant_id,code,name) VALUES('fac_pages',$1,'DOC','Documentos')",[tenantId]);
    await pool.query("INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,'fac_pages','DOC','Documentos',1)",[subjectId,tenantId]);
    const service=new DocumentIngestionService(pool);const policies=new DocumentPolicyService(pool);const store=new LocalDiskBlobStore(dir);
    const addFile=async(id:string,pages:number,text?:any)=>{const buffer=documentPdf(pages,text);await store.put(id,encryptBuffer(buffer));
      await pool.query("INSERT INTO files(id,tenant_id,filename,mime_type,size_bytes,storage_key,uploaded_by,created_at,sha256,course_subject_id) VALUES($1,$2,$3,'application/pdf',$4,$1,$5,1,$6,$7)",[id,tenantId,id+'.pdf',buffer.length,userId,crypto.createHash('sha256').update(buffer).digest('hex'),subjectId]);return id;};
    const input={fileId:await addFile('file292',292),requestId:'req292',metadata:{title:'Libro de 292 páginas',type:'PDF',reference:'292.pdf'}};
    let op:any;
    await t.test('Alta idempotente, sin modificar fuentes antes de confirmar',async()=>{
      assert.ok((await service.list(p,subjectId)).some(x=>x.fileId===input.fileId),'Una carga interrumpida antes de crear la operación debe poder recuperarse');
      op=await service.start(p,subjectId,input);assert.equal(op.status,'PENDING');
      const duplicates=await Promise.all([service.start(p,subjectId,input),service.start(p,subjectId,input)]);assert.ok(duplicates.every(x=>x.id===op.id));
      assert.equal((await service.start(p,subjectId,{...input,requestId:'another-request'})).id,op.id);
      await assert.rejects(()=>service.start(p,subjectId,{...input,metadata:{...input.metadata,title:'Otro'}}),{code:'KNOWLEDGE_INGESTION_IDEMPOTENCY_CONFLICT'});
      assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_sources WHERE tenant_id=$1',[tenantId])).rows[0].n,0);
    });
    await t.test('Extracción por páginas con progreso durable y vista de última página',async()=>{
      const result=await service.run(tenantId,op.id);assert.equal(result.status,'AWAITING_REVIEW',JSON.stringify(await service.get(p,subjectId,op.id)));
      op=await service.get(p,subjectId,op.id);assert.equal(op.completedUnits,292);
      const page=await service.unit(p,subjectId,op.id,292);assert.match(page.unit.text,/MARCADOR292/);assert.equal(page.issues.length,0);
      assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_chunks WHERE tenant_id=$1',[tenantId])).rows[0].n,0);
      await assert.rejects(()=>service.get({...p,role:'estudiante'},subjectId,op.id));
      await assert.rejects(()=>service.get(p,'other-course',op.id));
    });
    await t.test('Confirmación válida, cobertura completa, publicación atómica y dedupe',async()=>{
      await assert.rejects(()=>service.confirm(p,subjectId,op.id,'0'.repeat(64),[]),{code:'DOCUMENT_REVIEW_STALE'});
      await service.confirm(p,subjectId,op.id,op.manifestHash,[]);
      const indexed=await service.run(tenantId,op.id);assert.equal(indexed.status,'COMPLETED',JSON.stringify(await service.get(p,subjectId,op.id)));
      const complete=await service.get(p,subjectId,op.id);assert.ok(complete.sourceId);
      const rows=(await pool.query('SELECT content,page_start,page_end FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2 ORDER BY chunk_index',[tenantId,complete.sourceId])).rows;
      assert.equal(rows.length,292);assert.equal(rows[291].page_start,291);assert.equal(rows[291].page_end,292);assert.match(rows[291].content,/MARCADOR292/);
      const rag=new RagService(pool);
      for(const marker of ['MARCADOR1','MARCADOR147','MARCADOR292']){
        const found=await rag.retrieve({tenantId,query:marker+' inexistenteabcdef',workshopVersion:{subjectId,config:{knowledgeMode:'MIXED',knowledgeSourceIds:[complete.sourceId]}},k:3});
        assert.ok(found.retrieved.some(c=>c.content.includes(marker)),marker+' debe ser recuperable aun si falla la búsqueda conjuntiva');
        assert.ok(found.retrieved.every(c=>c.pageEnd));assert.ok(found.retrieved.length<=3);
      }
      assert.equal((await service.start(p,subjectId,{...input,requestId:'again-after-complete'})).sourceId,complete.sourceId);
      assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_sources WHERE tenant_id=$1',[tenantId])).rows[0].n,1);
      assert.equal((await service.action(p,subjectId,op.id,'cancel')).status,'COMPLETED');
    });
    await t.test('Política administrable y reintento del mismo archivo tras rechazo',async()=>{
      let policy=await policies.get(tenantId);await policies.save(tenantId,userId,policy.revision,{...policy.policy,maxPdfPages:50});
      await assert.rejects(()=>policies.save(tenantId,userId,policy.revision,policy.policy),{code:'DOCUMENT_POLICY_CONFLICT'});
      const retry=await service.start(p,subjectId,{...input,fileId:await addFile('file51',51),requestId:'req51'});
      assert.equal((await service.run(tenantId,retry.id!)).status,'FAILED');
      assert.equal((await service.get(p,subjectId,retry.id!)).errorCode,'PDF_PAGE_LIMIT_EXCEEDED');
      policy=await policies.get(tenantId);await policies.save(tenantId,userId,policy.revision,{...policy.policy,maxPdfPages:500});
      await service.action(p,subjectId,retry.id!,'retry');assert.equal((await service.run(tenantId,retry.id!)).status,'AWAITING_REVIEW');
      // Simulate a hard restart with only the first ten committed pages retained.
      const checksum=(await pool.query('SELECT content_hash FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND unit_index=1',[tenantId,retry.id])).rows[0].content_hash;
      await pool.query('DELETE FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 AND unit_index>10',[tenantId,retry.id]);
      await pool.query(`UPDATE knowledge_ingestions SET status='RUNNING',stage='EXTRACTING',completed_units=10,lease_token='dead-worker',lease_until=1,
        extracted_characters=(SELECT sum(characters) FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2) WHERE tenant_id=$1 AND id=$2`,[tenantId,retry.id]);
      assert.equal((await service.get(p,subjectId,retry.id!)).canRetry,true);
      await service.action(p,subjectId,retry.id!,'retry');
      assert.equal((await new DocumentIngestionService(pool).run(tenantId,retry.id!)).status,'AWAITING_REVIEW');
      const restored=(await pool.query('SELECT unit_index,content_hash FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2 ORDER BY unit_index',[tenantId,retry.id])).rows;
      assert.equal(restored.length,51);assert.equal(restored[0].content_hash,checksum);
    });
    await t.test('Páginas sin texto y cancelación conservan el archivo y no activan fuente',async()=>{
      const empty=await service.start(p,subjectId,{...input,fileId:await addFile('blank',2,()=>''),requestId:'reqblank'});
      await service.run(tenantId,empty.id!);const status=await service.get(p,subjectId,empty.id!);
      await assert.rejects(()=>service.confirm(p,subjectId,empty.id!,status.manifestHash,[1,2]),{code:'INSUFFICIENT_TEXT'});
      assert.equal((await service.action(p,subjectId,empty.id!,'cancel')).status,'CANCELLED');
      await service.run(tenantId,empty.id!);assert.equal((await service.get(p,subjectId,empty.id!)).status,'CANCELLED');
      assert.ok(await store.exists('blank'));
      await pool.query('UPDATE knowledge_ingestions SET updated_at=1 WHERE tenant_id=$1 AND id=$2',[tenantId,empty.id]);
      await new DataLifecycleService(pool,store).purgeRetention(tenantId,userId,'admin');
      assert.equal((await pool.query('SELECT count(*)::int n FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2',[tenantId,empty.id])).rows[0].n,0);
      assert.equal((await pool.query('SELECT count(*)::int n FROM document_job_units WHERE tenant_id=$1 AND ingestion_id=$2',[tenantId,op.id])).rows[0].n,292);
      assert.ok(await store.exists('blank'));
      assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_sources WHERE tenant_id=$1',[tenantId])).rows[0].n,1);
    });
  });}finally{process.env.BLOB_STORAGE_PATH=prior;await fs.rm(dir,{recursive:true,force:true});}
});

test('HA07a-T03: ingesta documental conserva y reutiliza la edición sin duplicar extracción ni contenido', {timeout:180000}, async()=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'daniela-offering-ingestion-'));
  const prior=process.env.BLOB_STORAGE_PATH;process.env.BLOB_STORAGE_PATH=dir;
  try{await withTestDb(async(pool:any)=>{
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`ha07ing_t_${suffix}`,admin:`ha07ing_a_${suffix}`,faculty:`ha07ing_f_${suffix}`,subject:`ha07ing_s_${suffix}`,
      periodA:`ha07ing_pa_${suffix}`,periodB:`ha07ing_pb_${suffix}`,offerA:`ha07ing_oa_${suffix}`,offerB:`ha07ing_ob_${suffix}`,sectionFile:`ha07ing_file_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Admin HA07a','admin','local','ACTIVE',$4)`,
      [f.admin,f.tenant,`${f.admin}@fixture.invalid`,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'HA07','HA07')`,[f.faculty,f.tenant]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,'HA07','Ingesta scoped',3)`,[f.subject,f.tenant,f.faculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$3,'A',false,$4,$5),($2,$3,'B',false,$4,$5)`,[f.periodA,f.periodB,f.tenant,now-86400000,now+86400000]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)`,[f.tenant,now]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)`,[f.offerA,f.tenant,f.subject,f.periodA,f.admin,now,f.offerB,f.periodB]);
    const store=new LocalDiskBlobStore(dir),fileId=f.sectionFile,buffer=documentPdf(2);
    await store.put(fileId,encryptBuffer(buffer));
    await pool.query(`INSERT INTO files(id,tenant_id,filename,mime_type,size_bytes,storage_key,uploaded_by,created_at,sha256,course_subject_id)
      VALUES($1,$2,'ha07a.pdf','application/pdf',$3,$1,$4,$5,$6,$7)`,
      [fileId,f.tenant,buffer.length,f.admin,now,crypto.createHash('sha256').update(buffer).digest('hex'),f.subject]);
    const principal={tenantId:f.tenant,userId:f.admin,role:'admin'};
    const service=new DocumentIngestionService(pool);
    const started=await service.start(principal,f.subject,{fileId,requestId:`ha07a-${suffix}`,metadata:{title:'Fuente HA07a',type:'PDF',reference:'fixture.pdf'},offeringId:f.offerA});
    assert.equal(started.offeringId,f.offerA);
    assert.equal((await pool.query('SELECT offering_id FROM knowledge_ingestions WHERE tenant_id=$1 AND id=$2',[f.tenant,started.id])).rows[0].offering_id,f.offerA);
    assert.equal((await service.run(f.tenant,started.id!)).status,'AWAITING_REVIEW');
    const review=await service.get(principal,f.subject,started.id!,f.offerA);
    await service.confirm(principal,f.subject,started.id!,review.manifestHash,[],undefined,f.offerA);
    const completed=await service.run(f.tenant,started.id!);
    const completedState=await service.get(principal,f.subject,started.id!,f.offerA);
    assert.equal(completed.status,'COMPLETED',JSON.stringify({completed,completedState}));
    const sourceId=(await service.get(principal,f.subject,started.id!,f.offerA)).sourceId;
    assert.ok(sourceId);
    assert.equal((await pool.query(`SELECT count(*)::int n FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3 AND offering_id=$4
      AND binding_type='REFERENCE' AND binding_status='ACTIVE'`,[f.tenant,f.subject,sourceId,f.offerA])).rows[0].n,1);
    await assert.rejects(()=>service.get(principal,f.subject,started.id!,f.offerB),{code:'KNOWLEDGE_INGESTION_SCOPE_MISMATCH'});
    const reused=await service.start(principal,f.subject,{fileId,requestId:`ha07a-reuse-${suffix}`,metadata:{title:'Fuente HA07a',type:'PDF',reference:'fixture.pdf'},offeringId:f.offerB});
    assert.equal(reused.reused,true);assert.equal(reused.offeringId,f.offerB);
    assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND file_id=$3',[f.tenant,f.subject,fileId])).rows[0].n,1);
    assert.equal((await pool.query('SELECT count(*)::int n FROM knowledge_chunks WHERE tenant_id=$1 AND source_id=$2',[f.tenant,sourceId])).rows[0].n,2);
    assert.deepEqual((await pool.query(`SELECT offering_id FROM knowledge_source_bindings WHERE tenant_id=$1 AND subject_id=$2 AND source_id=$3
      AND binding_type='REFERENCE' ORDER BY offering_id`,[f.tenant,f.subject,sourceId])).rows.map((row:any)=>row.offering_id),[f.offerA,f.offerB]);
    assert.deepEqual((await service.list(principal,f.subject,f.offerB)).map((row:any)=>row.sourceId),[],'list devuelve operaciones, no duplica el documento procesado');
  });}finally{process.env.BLOB_STORAGE_PATH=prior;await fs.rm(dir,{recursive:true,force:true});}
});
