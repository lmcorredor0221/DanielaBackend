import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';
import { AuthoringGenerationService } from '../dist/application/authoring/generation.service.js';

test('borradores visibles, retirada recuperable, aprobación invalidada y aislamiento por docente', async () => {
  await withTestDb(async pool => {
    const tenantId='tenant_library_test',teacherId='teacher_library_test',otherTeacherId='other_library_test';
    const subjectId='subject_library_test',draftId='draft_library_test',approvedId='draft_library_approved',publishedId='draft_library_published';
    const now=Date.now();
    await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)',
      [tenantId,'library-test','Biblioteca test','library.test',now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
      ($1,$3,$4,'Docente biblioteca','docente','local','ACTIVE',$5),($2,$3,$6,'Otro docente','docente','local','ACTIVE',$5)`,
      [teacherId,otherTeacherId,tenantId,'teacher-library@test.invalid',now,'other-library@test.invalid']);
    await pool.query('INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,$4)',
      ['faculty_library_test',tenantId,'LIB','Biblioteca']);
    await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name) VALUES($1,$2,$3,$4,$5)',
      [subjectId,tenantId,'faculty_library_test','LIB101','Talleres']);
    const seedDraft=async(id,title,status='DRAFT',contentHash=null)=>pool.query(`INSERT INTO workshop_drafts
      (id,tenant_id,teacher_id,subject_id,title,config,version,created_at,updated_at,status,content_hash,scope_resolution)
      VALUES($1,$2,$3,$4,$5,$6,1,$7,$7,$8,$9,'UNRESOLVED')`,[id,tenantId,teacherId,subjectId,title,JSON.stringify({phases:[]}),now,status,contentHash]);
    await seedDraft(draftId,'Borrador vacío');
    const approvalHash='a'.repeat(64);
    await seedDraft(approvedId,'Aprobado sin publicar','APPROVED',approvalHash);
    await seedDraft(publishedId,'Taller publicado','PUBLISHED',approvalHash);
    await pool.query(`INSERT INTO workshop_approvals(tenant_id,draft_id,draft_revision,content_hash,approved_by_id,approved_at)
      VALUES($1,$2,1,$3,$4,$5)`,[tenantId,approvedId,approvalHash,teacherId,now]);
    await pool.query(`INSERT INTO authoring_preview_sessions(tenant_id,id,teacher_id,draft_id,version,state,created_at,updated_at)
      VALUES($1,$2,$3,$4,1,'{}',$5,$5)`,[tenantId,'preview_library_test',teacherId,draftId,now]);

    const service=new AuthoringDraftService(pool),actor={tenantId,userId:teacherId,role:'docente'};
    const other={tenantId,userId:otherTeacherId,role:'docente'};
    const opRepo=new PgAuthoringOperationRepository(pool),generation=new AuthoringGenerationService(pool);
    assert.equal((await service.list(actor)).length,2,'el borrador publicado se lista como taller');
    assert.deepEqual(await service.list(other),[],'un docente no ve borradores de otro');
    await assert.rejects(service.delete(actor,draftId,0,'delete-library-stale'),error=>error.code==='DRAFT_REVISION_CONFLICT');

    const operation=(id,requestHash,status='PENDING',candidate=null)=>({id,tenantId,teacherId,draftId,baseRevision:1,scope:'FULL',lockedFields:[],requestHash,status,
      model:'fixture-offline',promptTokens:0,completionTokens:0,cachedTokens:0,costUsd:0,usageStatus:'NONE',usageSource:'LOCAL',durationMs:0,
      repaired:false,candidate,createdAt:now+1,updatedAt:now+1});
    const queued=operation('aop_library_pending','b'.repeat(64));
    await opRepo.createQueuedIfAbsent(queued,{actor,options:{},draft:{title:'Borrador vacío'}},'delete-pending-library');
    const savedStage={stage:'DESIGN',unit:'workshop',output:{title:'Diseño guardado'},finishReason:'stop'};
    await opRepo.recordCheckpoint(tenantId,queued.id,{stage_DESIGN_workshop:savedStage,partialCandidate:{title:'Propuesta parcial'}});
    const failed=operation('aop_library_failed','c'.repeat(64),'FAILED');
    await opRepo.create(failed);
    await opRepo.recordCheckpoint(tenantId,failed.id,{partialCandidate:{title:'Evidencia del fallo'}});

    const removed=await service.delete(actor,draftId,1,'delete-library-test-1');
    assert.equal(removed.draft.status,'DELETED');
    assert.equal(removed.draft.revision,2);
    assert.equal(removed.draft.previewCount,1);
    assert.equal(removed.cancelledOperations,1,'el retiro cancela el trabajo pendiente dentro de la misma transacción');
    assert.equal((await service.list(actor)).some(row=>row.id===draftId),false);
    const cancelled=(await opRepo.findById(tenantId,queued.id));
    assert.equal(cancelled.status,'CANCELLED');assert.equal(cancelled.stage,'CANCELLED');
    assert.equal(cancelled.progress.cancelReason,'DRAFT_DELETED');assert.equal(cancelled.progress.resumeAvailable,false);
    assert.deepEqual((await opRepo.getCheckpoints(tenantId,queued.id)).stage_DESIGN_workshop,savedStage,'el checkpoint previo se conserva');
    assert.equal((await pool.query("SELECT status FROM outbox_events WHERE tenant_id=$1 AND payload->>'operationId'=$2",[tenantId,queued.id])).rows[0].status,'CANCELLED');
    const receiptKey=`responseReceipt_${'f'.repeat(40)}`;
    await opRepo.recordCheckpoint(tenantId,queued.id,{[receiptKey]:{archivedLateResponse:true}});
    const afterLateResponse=await opRepo.findById(tenantId,queued.id);
    assert.equal(afterLateResponse.status,'CANCELLED','la respuesta tardía se archiva sin reactivar la operación');
    assert.equal(afterLateResponse.candidate,null,'una respuesta tardía no crea candidato');
    assert.equal((await opRepo.getCheckpoints(tenantId,queued.id))[receiptKey].archivedLateResponse,true);
    assert.equal(await opRepo.isDispatchAllowed(tenantId,queued.id,draftId),false,'el tombstone impide un despacho adicional');
    assert.equal((await opRepo.findById(tenantId,failed.id)).status,'FAILED','un fallo histórico y su evidencia permanecen para inspección');
    assert.equal((await generation.runQueuedOperation(tenantId,queued.id)).status,'CANCELLED','el worker hace no-op al recibir un evento ya cancelado');
    const repeatedCancel=await generation.cancelOperation(actor,queued.id);
    assert.deepEqual({cancelled:repeatedCancel.cancelled,alreadyCancelled:repeatedCancel.alreadyCancelled,status:repeatedCancel.status},
      {cancelled:true,alreadyCancelled:true,status:'CANCELLED'},'cancelar dos veces devuelve el estado final idempotente');
    const includingDeleted=await service.list(actor,{includeDeleted:true});
    assert.equal(includingDeleted.find(row=>row.id===draftId).status,'DELETED');
    const replay=await service.delete(actor,draftId,1,'delete-library-test-1');
    assert.equal(replay.alreadyDeleted,true);
    assert.equal(replay.cancelledOperations,0);
    await assert.rejects(service.delete(other,draftId,2,'delete-library-forbidden'),error=>error.code==='NOT_FOUND');

    const approvedRemoval=await service.delete(actor,approvedId,1,'delete-approved-test');
    assert.equal(approvedRemoval.draft.status,'DELETED');
    const restored=await service.restore(actor,approvedId,2,'restore-approved-test');
    assert.equal(restored.draft.status,'DRAFT');
    assert.equal(restored.draft.revision,3);
    assert.equal(restored.draft.title,'Aprobado sin publicar');
    assert.equal(restored.draft.offeringId,null,'un borrador histórico mantiene su ámbito no resuelto');
    assert.equal(restored.draft.scopeResolution,'UNRESOLVED','el ciclo de restauración conserva el ámbito histórico no resuelto');
    assert.equal(restored.draft.approval,null,'la aprobación anterior no se reactiva');
    assert.equal((await service.list(actor)).some(row=>row.id===approvedId),true);
    const completed=operation('aop_library_completed','d'.repeat(64),'COMPLETED',{title:'Candidato guardado'});
    await opRepo.create(completed);
    const completedCancellation=await generation.cancelOperation(actor,completed.id);
    assert.equal(completedCancellation.cancelled,false);
    assert.equal(completedCancellation.status,'COMPLETED');
    assert.equal(completedCancellation.candidateAvailable,true);
    assert.equal(completedCancellation.dispositionRequired,true,'un candidato completo se conserva para decidir revisarlo o retirarlo');
    await assert.rejects(service.delete(actor,publishedId,1,'delete-published-test'),error=>error.code==='PUBLISHED_DRAFT_IMMUTABLE');

    const retained=await pool.query('SELECT count(*)::int AS n FROM authoring_preview_sessions WHERE tenant_id=$1 AND draft_id=$2',[tenantId,draftId]);
    assert.equal(retained.rows[0].n,1,'la prueba del sandbox se conserva tras retirar el borrador');
    const lifecycle=await pool.query('SELECT action FROM workshop_draft_lifecycle_events WHERE tenant_id=$1 ORDER BY action',[tenantId]);
    assert.deepEqual(lifecycle.rows.map(row=>row.action),['DELETE','DELETE','RESTORE']);
  },{migrate:true});
});
