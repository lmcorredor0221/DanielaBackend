import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { canonicalAuthoringJson } from '@plataforma/domain';
import { withTestDb } from './helpers/db.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';
import { AuthoringGenerationService } from '../dist/application/authoring/generation.service.js';

test('P12-05a: historial por revisión incluye FAILED/CANCELLED, pagina y recibe respuesta idempotente',async()=>{
 await withTestDb(async(pool)=>{
  const tenantId='inst_andina',stamp=Date.now(),teacherId=`usr_p1205a_${stamp}`,facultyId=`fac_p1205a_${stamp}`;
  const subjectId=`sub_p1205a_${stamp}`,draftId=`dr_p1205a_${stamp}`;
  await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
    VALUES($1,$2,'Tenant P12-05a','p1205a.local','ACTIVE',$3,$3) ON CONFLICT(id) DO NOTHING`,[tenantId,`p1205a_${stamp}`,stamp]);
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
    VALUES($1,$2,$3,'Docente P12-05a','docente','local','ACTIVE',$4)`,[teacherId,tenantId,`${teacherId}@andina.edu`,stamp]);
  await pool.query('INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,$3,$4)',[facultyId,tenantId,'Facultad P12-05a',`F${stamp}`]);
  await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,$5,3)',[subjectId,tenantId,facultyId,`S${stamp}`,'Asignatura P12-05a']);
  await pool.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,config,version,created_at,updated_at)
    VALUES($1,$2,$3,$4,'{}'::jsonb,3,$5,$5)`,[draftId,tenantId,teacherId,subjectId,stamp]);
  const repo=new PgAuthoringOperationRepository(pool),service=new AuthoringGenerationService(pool);
  const make=(suffix,status,revision,createdAt)=>({id:`aop_p1205a_${stamp}_${suffix}`,tenantId,teacherId,draftId,baseRevision:revision,scope:'FULL',
    lockedFields:[],requestHash:crypto.randomBytes(32).toString('hex'),status,model:'fixture',promptTokens:0,completionTokens:0,cachedTokens:0,costUsd:0,
    usageStatus:'NONE',usageSource:'LOCAL',durationMs:0,repaired:false,errorMessage:null,progress:{errorCode:status==='FAILED'?'FIXTURE_FAILURE':null},
    createdAt,updatedAt:createdAt});
  const failed=make('1','FAILED',1,stamp+1),cancelled=make('2','CANCELLED',1,stamp+2),completed=make('3','COMPLETED',3,stamp+3);
  await repo.create(failed);await repo.create(cancelled);await repo.create(completed);
  const providerRequestId=`provider_req_${stamp}`;
  const capture={simulated:true,attemptCount:1,response:{requestId:providerRequestId,status:'COMPLETED',output:{reply:'contenido durable'},
    modelMetadata:{provider:'mock',model:'fixture'},usage:{inputTokens:3,outputTokens:4,cachedTokens:0,estimatedCostUsd:0.001}}};
  const receipt={version:1,tenantId,draftId,operationId:failed.id,sourceRevision:1,operationRequestHash:failed.requestHash,dispatchKey:'d'.repeat(64),
    providerRequestId,providerRequestHash:'e'.repeat(64),leaseToken:null,capture,receivedAt:stamp};
  const receiptBinding={version:receipt.version,tenantId:receipt.tenantId,draftId:receipt.draftId,operationId:receipt.operationId,
    sourceRevision:receipt.sourceRevision,operationRequestHash:receipt.operationRequestHash,dispatchKey:receipt.dispatchKey,
    providerRequestId:receipt.providerRequestId,providerRequestHash:receipt.providerRequestHash,leaseToken:receipt.leaseToken,capture:receipt.capture};
  receipt.receiptHash=crypto.createHash('sha256').update(canonicalAuthoringJson(receiptBinding)).digest('hex');
  const receiptKey=`responseReceipt_${crypto.createHash('sha256').update(providerRequestId).digest('hex').slice(0,40)}`;
  assert.equal(await repo.recordResponseReceipt(tenantId,failed.id,receiptKey,receipt),true);
  assert.equal(await repo.recordResponseReceipt(tenantId,failed.id,receiptKey,receipt),true,'repetir el mismo recibo no duplica ni sobrescribe');
  await assert.rejects(repo.recordResponseReceipt(tenantId,failed.id,receiptKey,{...receipt,receiptHash:'b'.repeat(64)}),error=>error.code==='AUTHORING_RESPONSE_RECEIPT_CONFLICT');
  const saved=await repo.getCheckpoints(tenantId,failed.id);
  assert.equal(saved[receiptKey].capture.response.output.reply,'contenido durable');
  const page=await service.getGenerationHistory({tenantId,userId:teacherId,role:'docente'},draftId,{revision:1,limit:1});
  assert.equal(page.items.length,1);assert.equal(page.hasMore,true);assert.equal(page.items[0].status,'CANCELLED');
  const next=await service.getGenerationHistory({tenantId,userId:teacherId,role:'docente'},draftId,{revision:1,limit:1,cursor:page.nextCursor});
  assert.equal(next.items.length,1);assert.equal(next.items[0].status,'FAILED');assert.equal(next.hasMore,false);
  const all=await service.getGenerationHistory({tenantId,userId:teacherId,role:'docente'},draftId,{limit:10});
  assert.deepEqual(new Set(all.items.map(item=>item.status)),new Set(['FAILED','CANCELLED','COMPLETED']));
  await assert.rejects(service.getGenerationHistory({tenantId,userId:`usr_other_${stamp}`,role:'docente'},draftId),error=>error.code==='NOT_FOUND');
  const resumed=await repo.requeueFailedWithCheckpoints(tenantId,failed.id);
  assert.equal(resumed.status,'PENDING','un recibo completo y vinculado basta para reanudar aunque todavía no exista checkpoint stage_*');
  assert.equal((await repo.getCheckpoints(tenantId,failed.id))[receiptKey].capture.response.output.reply,'contenido durable');
  const invalid=make('4','FAILED',3,stamp+4);await repo.create(invalid);
  const invalidId=`request_invalid_${stamp}`,invalidCapture={...capture,response:{...capture.response,requestId:invalidId}};
  const invalidReceipt={...receipt,operationId:invalid.id,sourceRevision:3,operationRequestHash:invalid.requestHash,providerRequestId:invalidId,capture:invalidCapture,receiptHash:'a'.repeat(64)};
  const invalidKey=`responseReceipt_${crypto.createHash('sha256').update(invalidId).digest('hex').slice(0,40)}`;
  await repo.recordResponseReceipt(tenantId,invalid.id,invalidKey,invalidReceipt);
  await assert.rejects(repo.requeueFailedWithCheckpoints(tenantId,invalid.id),error=>error.code==='AUTHORING_CHECKPOINT_NOT_RECOVERABLE',
    'un hash o binding inválido no habilita reanudación');
  console.log(JSON.stringify({p12_05a_history:'PASS',database:'disposable-schema',historyStatuses:all.items.map(item=>item.status),
    revisionFilter:1,pagination:'PASS',receiptReplay:'IDEMPOTENT',receiptOnlyResume:'PASS',invalidReceiptResume:'REJECTED',unauthorizedRead:'404',schema:process.env.E2E_TEST_SCHEMA||null}));
 });
});
