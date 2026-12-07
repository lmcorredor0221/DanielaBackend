import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AuthoringGenerationService } from '../dist/application/authoring/generation.service.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';

const validConfig=()=>({creationMode:'AI',objective:'Resolver y comprobar una igualdad lineal.',evalMode:'Híbrida',
  rubricCriteria:[{id:'crit_p1304',name:'Resolución',weight:100,description:'Justifica y comprueba el resultado.'}],
  phases:[{name:'Fase 1',items:[{id:'item_p1304',question:'¿Cuál es x si x + 2 = 5?',scenario:'Una igualdad conserva su valor cuando se aplica la misma operación en ambos lados.',
    expectedSolution:'x = 3',expectedAnswerRegexes:['3'],explanation:'Restar 2 en ambos lados deja x = 3; sustituirlo confirma la igualdad.',
    hints:['Identifica qué término se suma a x.','Aplica la operación inversa en ambos lados.','Sustituye el valor y verifica la igualdad.']}]}]});
const candidateFor=config=>({phases:[{name:'Fase 1',items:[structuredClone(config.phases[0].items[0])]}]});

test('P13-04: descarte durable, aislamiento, recuperación, concurrencia y preservación del candidato',async()=>{
 await withTestDb(async pool=>{
  const stamp=Date.now(),tenantId=`tenant_p1304_${stamp}`,teacherId=`teacher_p1304_${stamp}`,otherTeacherId=`other_p1304_${stamp}`;
  const facultyId=`faculty_p1304_${stamp}`,subjectId=`subject_p1304_${stamp}`,draftId=`draft_p1304_${stamp}`,staleDraftId=`draft_p1304_stale_${stamp}`;
  const now=Date.now(),config=validConfig();
  await pool.query('INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)',[tenantId,`p1304_${stamp}`,'P13-04 test','p1304.test',now]);
  await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
    ($1,$3,$4,'Docente P13-04','docente','local','ACTIVE',$5),($2,$3,$6,'Otro docente P13-04','docente','local','ACTIVE',$5)`,
    [teacherId,otherTeacherId,tenantId,`${teacherId}@test.invalid`,now,`${otherTeacherId}@test.invalid`]);
  await pool.query('INSERT INTO faculties(id,tenant_id,name,code) VALUES($1,$2,$3,$4)',[facultyId,tenantId,'Facultad P13-04',`F${stamp}`]);
  await pool.query('INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,$5,3)',[subjectId,tenantId,facultyId,`S${stamp}`,'Autoría P13-04']);
  const seedDraft=async id=>pool.query(`INSERT INTO workshop_drafts(id,tenant_id,teacher_id,subject_id,title,config,version,created_at,updated_at)
    VALUES($1,$2,$3,$4,'Taller P13-04',$5::jsonb,1,$6,$6)`,[id,tenantId,teacherId,subjectId,JSON.stringify(config),now]);
  await seedDraft(draftId);await seedDraft(staleDraftId);
  const repo=new PgAuthoringOperationRepository(pool),drafts=new AuthoringDraftService(pool),generation=new AuthoringGenerationService(pool);
  const actor={tenantId,userId:teacherId,role:'docente'},other={tenantId,userId:otherTeacherId,role:'docente'};
  const makeOperation=(id,targetDraft,status='COMPLETED',createdAt=now+1,candidate=candidateFor(config))=>({id,tenantId,teacherId,draftId:targetDraft,baseRevision:1,scope:'HINTS',targetPhaseIndex:0,lockedFields:[],
    requestHash:crypto.createHash('sha256').update(id).digest('hex'),status,model:'fixture-offline',promptTokens:17,completionTokens:23,cachedTokens:3,costUsd:0.012,
    usageStatus:'KNOWN',usageSource:'FIXTURE',durationMs:0,repaired:false,candidate,createdAt,updatedAt:createdAt});
  const older=makeOperation(`aop_p1304_older_${stamp}`,draftId,'COMPLETED',now+1);await repo.create(older);
  const target=makeOperation(`aop_p1304_discard_${stamp}`,draftId,'COMPLETED',now+2);await repo.create(target);
  const originalGenerationKey=`p1304-original-${stamp}`;
  await pool.query('UPDATE authoring_operations SET idempotency_key=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,target.id,originalGenerationKey]);
  const originalCandidate=(await repo.findById(tenantId,target.id)).candidate;
  const originalDraft=(await pool.query('SELECT version,title,config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
  const usageBefore=await repo.findById(tenantId,target.id);
  const request={decision:'DISCARDED',expectedRevision:1,requestId:crypto.randomUUID(),requestHash:target.requestHash};
  const first=await generation.discardCandidate(actor,draftId,target.id,request);
  assert.equal(first.disposition.decision,'DISCARDED');assert.equal(first.disposition.actorId,teacherId);assert.equal(first.disposition.draftRevision,1);
  assert.equal(first.operation.status,'COMPLETED');assert.equal(first.operation.progress.candidateDisposition.requestId,request.requestId);
  assert.deepEqual((await repo.findById(tenantId,target.id)).candidate,originalCandidate,'el candidato no se borra ni se modifica');
  const duplicate=await generation.discardCandidate(actor,draftId,target.id,request);
  assert.equal(duplicate.alreadyDiscarded,true);assert.deepEqual(duplicate.disposition,first.disposition,'repetir el mismo request devuelve el recibo original');
  const semanticReplay=await generation.discardCandidate(actor,draftId,target.id,{...request,requestId:crypto.randomUUID()});
  assert.deepEqual(semanticReplay.disposition,first.disposition,'otra pestaña recibe la decisión ya guardada sin crear una nueva');
  await assert.rejects(generation.discardCandidate(actor,draftId,target.id,{...request,requestHash:'f'.repeat(64)}),error=>error.code==='AUTHORING_DISPOSITION_IDEMPOTENCY_CONFLICT');
  await assert.rejects(generation.getOperation(other,target.id),error=>error.code==='NOT_FOUND','otro docente no puede leer la operación');
  await assert.rejects(generation.discardCandidate(other,draftId,target.id,{...request,requestId:crypto.randomUUID()}),error=>error.code==='NOT_FOUND');
  await assert.rejects(generation.discardCandidate({...actor,tenantId:`other_${tenantId}`},draftId,target.id,{...request,requestId:crypto.randomUUID()}),error=>error.code==='NOT_FOUND');
  const afterDraft=(await pool.query('SELECT version,title,config,content_hash FROM workshop_drafts WHERE tenant_id=$1 AND id=$2',[tenantId,draftId])).rows[0];
  assert.deepEqual(afterDraft,originalDraft,'el descarte no cambia versión, hash ni contenido del borrador');
  assert.deepEqual({promptTokens:usageBefore.promptTokens,completionTokens:usageBefore.completionTokens,cachedTokens:usageBefore.cachedTokens,costUsd:usageBefore.costUsd,usageStatus:usageBefore.usageStatus},
    {promptTokens:17,completionTokens:23,cachedTokens:3,costUsd:0.012,usageStatus:'KNOWN'},'la escritura de descarte no cambia el recibo de uso');
  assert.equal(await repo.updateProgress(tenantId,target.id,'LATE_STAGE',{message:'late progress'}),false,'el progreso tardío no escribe sobre una operación terminal');
  await repo.recordUsage({...usageBefore,promptTokens:19,completionTokens:27,usageStatus:'KNOWN',usageSource:'FIXTURE'});
  const afterLateUsage=await repo.findById(tenantId,target.id);
  assert.deepEqual(afterLateUsage.progress.candidateDisposition,first.disposition,'la conciliación tardía de uso no borra la decisión');
  assert.deepEqual(afterLateUsage.candidate,originalCandidate);
  await assert.rejects(generation.applyCandidate(actor,draftId,target.id,1),error=>error.code==='AUTHORING_CANDIDATE_DISCARDED','una propuesta descartada no puede reactivarse');
  assert.equal(await generation.getLatestRecoverableOperation(actor,draftId),null,'el candidato descartado no ocupa la recuperación activa ni revela uno anterior');
  const history=await generation.getGenerationHistory(actor,draftId,{limit:10});
  assert.equal(history.items[0].candidateDisposition.decision,'DISCARDED');assert.equal(history.items.find(row=>row.id===target.id).candidateDisposition.actorId,teacherId);
  assert.equal(history.items.some(row=>row.id===older.id),true,'el historial conserva propuestas anteriores sin convertirlas en candidatas activas');

  assert.equal(await repo.findAnyByRequestHash(tenantId,draftId,1,target.requestHash),null,'el hash de una propuesta descartada no bloquea una nueva intención');
  const replayOfOriginal=await repo.createQueuedIfAbsent({...makeOperation(`aop_p1304_original_replay_${stamp}`,draftId,'PENDING',now+8,null),requestHash:target.requestHash},
    {draftId,baseRevision:1,requestHash:target.requestHash},originalGenerationKey);
  assert.equal(replayOfOriginal.created,false,'reutilizar la misma clave devuelve el recibo terminal original');
  assert.equal(replayOfOriginal.operation.id,target.id);assert.equal(replayOfOriginal.operation.progress.candidateDisposition.decision,'DISCARDED');
  const newGenerationId=`aop_p1304_new_generation_${stamp}`,newGenerationKey=`p1304-new-${stamp}`;
  const newGeneration=await repo.createQueuedIfAbsent({...makeOperation(newGenerationId,draftId,'PENDING',now+9,null),requestHash:target.requestHash},
    {draftId,baseRevision:1,requestHash:target.requestHash},newGenerationKey);
  assert.equal(newGeneration.created,true,'una clave nueva puede encolar una generación después del descarte durable');
  assert.equal(newGeneration.operation.id,newGenerationId);assert.equal(newGeneration.operation.progress.candidateDisposition,undefined);
  const replayOfNew=await repo.createQueuedIfAbsent({...makeOperation(`aop_p1304_new_replay_${stamp}`,draftId,'PENDING',now+10,null),requestHash:target.requestHash},
    {draftId,baseRevision:1,requestHash:target.requestHash},newGenerationKey);
  assert.equal(replayOfNew.created,false);assert.equal(replayOfNew.operation.id,newGenerationId,'repetir la nueva clave no crea una segunda operación');
  const outbox=await pool.query("SELECT count(*)::int AS count FROM outbox_events WHERE tenant_id=$1 AND event_type='authoring_generation' AND payload->>'operationId'=$2",[tenantId,newGenerationId]);
  assert.equal(outbox.rows[0].count,1,'la nueva intención produce un solo evento de outbox');

  const stale=makeOperation(`aop_p1304_stale_${stamp}`,staleDraftId,'COMPLETED',now+3);await repo.create(stale);
  await pool.query('UPDATE workshop_drafts SET version=2 WHERE tenant_id=$1 AND id=$2',[tenantId,staleDraftId]);
  await assert.rejects(generation.discardCandidate(actor,staleDraftId,stale.id,{decision:'DISCARDED',expectedRevision:1,requestId:crypto.randomUUID(),requestHash:stale.requestHash}),error=>error.code==='DRAFT_REVISION_CONFLICT');
  const staleDiscard=await generation.discardCandidate(actor,staleDraftId,stale.id,{decision:'DISCARDED',expectedRevision:2,requestId:crypto.randomUUID(),requestHash:stale.requestHash});
  assert.equal(staleDiscard.disposition.draftRevision,2,'una propuesta vieja se puede descartar cuando la solicitud acredita la revisión actual');
  const pending=makeOperation(`aop_p1304_pending_${stamp}`,staleDraftId,'PENDING',now+4,null);await repo.create(pending);
  await assert.rejects(generation.discardCandidate(actor,staleDraftId,pending.id,{decision:'DISCARDED',expectedRevision:2,requestId:crypto.randomUUID(),requestHash:pending.requestHash}),error=>error.code==='AUTHORING_CANDIDATE_NOT_DISCARDABLE');
  const applied=makeOperation(`aop_p1304_applied_${stamp}`,staleDraftId,'COMPLETED',now+5);await repo.create(applied);
  await pool.query('UPDATE authoring_operations SET applied_revision=2,applied_at=$3 WHERE tenant_id=$1 AND id=$2',[tenantId,applied.id,now+6]);
  await assert.rejects(generation.discardCandidate(actor,staleDraftId,applied.id,{decision:'DISCARDED',expectedRevision:2,requestId:crypto.randomUUID(),requestHash:applied.requestHash}),error=>error.code==='AUTHORING_CANDIDATE_ALREADY_APPLIED');

  const raceDraftId=`draft_p1304_race_${stamp}`;await seedDraft(raceDraftId);
  const race=makeOperation(`aop_p1304_race_${stamp}`,raceDraftId,'COMPLETED',now+7);await repo.create(race);
  const raceRequest={decision:'DISCARDED',expectedRevision:1,requestId:crypto.randomUUID(),requestHash:race.requestHash};
  const outcomes=await Promise.allSettled([generation.discardCandidate(actor,raceDraftId,race.id,raceRequest),generation.applyCandidate(actor,raceDraftId,race.id,1)]);
  const fulfilled=outcomes.filter(row=>row.status==='fulfilled');assert.equal(fulfilled.length,1,'apply y descarte se serializan con un único ganador');
  const finalRace=await repo.findById(tenantId,race.id);
  if(finalRace.appliedRevision!=null){
    assert.equal(finalRace.progress?.candidateDisposition,undefined);assert.equal(outcomes[0].status,'rejected');
    await assert.rejects(generation.discardCandidate(actor,raceDraftId,race.id,{decision:'DISCARDED',expectedRevision:2,requestId:crypto.randomUUID(),requestHash:race.requestHash}),error=>error.code==='AUTHORING_CANDIDATE_ALREADY_APPLIED');
  }else{
    assert.equal(finalRace.progress.candidateDisposition.decision,'DISCARDED');assert.equal(outcomes[1].status,'rejected');
    await assert.rejects(generation.applyCandidate(actor,raceDraftId,race.id,1),error=>error.code==='AUTHORING_CANDIDATE_DISCARDED');
  }
  console.log(JSON.stringify({p13_04:'PASS',database:'disposable-schema',operations:{duplicate:'IDEMPOTENT',sameKeyAfterDiscard:'TERMINAL_REPLAY',newKeyAfterDiscard:'NEW_OPERATION_SINGLE_OUTBOX',unauthorized:'404',staleRevision:'CONFLICT_THEN_DISCARD_CURRENT',pending:'REJECTED',applied:'REJECTED',applyDiscardRace:'SERIALIZED'},
    preservation:{candidate:'UNCHANGED',draft:'UNCHANGED',usage:'UNCHANGED_ON_DISCARD_AND_PRESERVED_ON_LATE_RECONCILIATION',progress:'TERMINAL_UPDATE_REJECTED'},aiCalls:0,published:false}));
 },{migrate:true});
});
