import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { RolloverCommandResponseSchema, RolloverPreviewResponseSchema } from '@plataforma/contracts';
import { withMtFixture } from './helpers/mt-fixture.js';

const stable=(value:any):string=>Array.isArray(value)?`[${value.map(stable).join(',')}]`:value&&typeof value==='object'
  ?`{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`:JSON.stringify(value)??'null';
const hash=(value:unknown)=>crypto.createHash('sha256').update(stable(value)).digest('hex');

test('HA08c-T01: copia durable, cancelación segura, fallo parcial y retry', {timeout:180000}, async()=>{
  const {cleanup}=await withMtFixture(async fixture=>{
    const [{OutboxWorker},{registerBossWorkers}]=await Promise.all([
      import('../dist/jobs/outbox-worker.js'),import('../dist/jobs/handlers.js')
    ]);
    const {apiPool,baseUrl,tenants,actors,tokens,academic,assertTenantContext}=fixture;
    const suffix=crypto.randomBytes(6).toString('hex'),now=Date.now();
    const source=`ha08b_src_${suffix}`,target=`ha08b_dst_${suffix}`,competency=`ha08b_comp_${suffix}`;
    const concept=`ha08b_concept_${suffix}`,objective=`ha08b_objective_${suffix}`;
    const workshop=`ha08b_workshop_${suffix}`,tutor=`ha08b_tutor_${suffix}`;
    await assertTenantContext(tenants.A,async client=>{
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',3,$5,$6,$6)`,[source,tenants.A,academic.subjectA,academic.periodA1,actors.adminA.id,now]);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,source_offering_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,'PREPARING',1,$6,$7,$7)`,[target,tenants.A,academic.subjectA,academic.periodA2,source,actors.adminA.id,now]);
      await client.query(`UPDATE class_sections SET offering_id=$3,scope_resolution='RESOLVED' WHERE tenant_id=$1 AND id=$2`,[tenants.A,academic.sectionA,source]);
      await client.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08b competency','Snapshot before source edit',$4,'RESOLVED')`,[competency,tenants.A,academic.subjectA,source]);
      await client.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08b concept','Concept description',$4,'RESOLVED')`,[concept,tenants.A,academic.subjectA,source]);
      await client.query(`INSERT INTO learning_objectives(id,tenant_id,subject_id,text,offering_id,scope_resolution)
        VALUES($1,$2,$3,'Objective captured before confirmation',$4,'RESOLVED')`,[objective,tenants.A,academic.subjectA,source]);
      await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
        VALUES($1,$2,$3,$4,$5)`,[tenants.A,academic.subjectA,`OFFER:${source}`,competency,concept]);
      await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id)
        VALUES($1,$2,$3,$4,$5)`,[tenants.A,academic.subjectA,`OFFER:${source}`,objective,competency]);
      const workshopConfig={schemaVersion:1,competencyIds:[competency],phases:[]};
      await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08b published workshop','PUBLISHED',1,$4::jsonb,$5,'RESOLVED')`,
        [workshop,tenants.A,academic.subjectA,JSON.stringify(workshopConfig),source]);
      await client.query(`INSERT INTO workshop_versions(id,workshop_id,tenant_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec,content_hash)
        VALUES($1,$2,$3,1,$4,$5,'HA08b fixture',$6::jsonb,'','',$7)`,
        [`ha08b_version_${suffix}`,workshop,tenants.A,now,actors.adminA.id,JSON.stringify(workshopConfig),'b'.repeat(64)]);
      await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,
        profile_type,origin,audience_scope,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08b tutor','ACTIVE',FALSE,1,$4,$5,$5,'SUBJECT','TEACHER','ALL_SUBJECT',$6,'RESOLVED')`,
        [tutor,tenants.A,academic.subjectA,actors.adminA.id,now,source]);
      await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at)
        VALUES($1,$2,$3,1,'{"knowledgeMode":"AI_ONLY"}'::jsonb,$4,$5)`,[tenants.A,academic.subjectA,tutor,actors.adminA.id,now]);
    });

    const headers={'Content-Type':'application/json',Authorization:'Bearer '+tokens.adminA};
    const sent:any[]=[],registered=new Map<string,Function>();
    const queuePrefix='ha08b_'+suffix+'_';
    await registerBossWorkers({async createQueue(){},async work(queue:string,_options:any,handler:Function){registered.set(queue,handler);}},
      {eventTypes:['academic_rollover'],queuePrefix,pool:apiPool,localConcurrency:2,availabilityPollIntervalMs:1});
    const outbox=new OutboxWorker(apiPool,{async send(queue,data){sent.push({queue,data});return 'ha08b_job';}},
      {tenantId:tenants.A,eventTypes:['academic_rollover'],queuePrefix,batchSize:1});
    const dispatchNext=async()=>{
      assert.equal(await outbox.processBatch(),1,'la confirmación añadió un único evento outbox procesable');
      const job=sent.shift();assert.ok(job);
      const handler=registered.get(job.queue);assert.equal(typeof handler,'function','el worker institucional registró la cola del evento');
      const result=await handler!({id:'ha08b_job_'+crypto.randomUUID(),data:job.data});
      return {job,result};
    };
    const staleResponse=await fetch(baseUrl+'/api/v1/academic/rollovers/preview',{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08b_stale_'+suffix,sourceOfferingId:source,targetOfferingId:target,
      selection:{curriculum:true,publishedWorkshops:false,tutorProfiles:false,knowledgeBindings:false,drafts:false,sections:false}
    })});
    assert.equal(staleResponse.status,201);
    const stale=RolloverPreviewResponseSchema.parse(await staleResponse.json()).preview;
    await assertTenantContext(tenants.A,client=>client.query(`UPDATE competencies SET description='Changed before confirmation' WHERE tenant_id=$1 AND id=$2`,[tenants.A,competency]));
    const staleExecute=await fetch(baseUrl+`/api/v1/academic/rollovers/${stale.id}/execute`,{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08b_stale_execute_'+suffix,expectedRevision:stale.revision,manifestHash:stale.manifestHash
    })});
    assert.equal(staleExecute.status,409,'cualquier cambio antes de confirmar invalida la vista previa');
    await assertTenantContext(tenants.A,client=>client.query(`UPDATE competencies SET description='Snapshot before source edit' WHERE tenant_id=$1 AND id=$2`,[tenants.A,competency]));

    const previewResponse=await fetch(baseUrl+'/api/v1/academic/rollovers/preview',{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08b_preview_'+suffix,sourceOfferingId:source,targetOfferingId:target,
      selection:{curriculum:true,publishedWorkshops:true,tutorProfiles:true,knowledgeBindings:true,drafts:false,sections:true}
    })});
    assert.equal(previewResponse.status,201);
    const preview=RolloverPreviewResponseSchema.parse(await previewResponse.json()).preview;
    assert.equal(preview.manifest.counts.COMPETENCY,1);
    assert.equal(preview.manifest.counts.CONCEPT,1);
    assert.equal(preview.manifest.counts.LEARNING_OBJECTIVE,1);
    assert.equal(preview.manifest.counts.WORKSHOP,1);
    assert.equal(preview.manifest.counts.TUTOR_PROFILE,1);
    assert.equal(preview.manifest.counts.SECTION,1);
    assert.equal(preview.manifest.counts.KNOWLEDGE_BINDING||0,0);

    const executeResponse=await fetch(baseUrl+`/api/v1/academic/rollovers/${preview.id}/execute`,{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08b_execute_'+suffix,expectedRevision:preview.revision,manifestHash:preview.manifestHash
    })});
    assert.equal(executeResponse.status,202);
    const queued=RolloverCommandResponseSchema.parse(await executeResponse.json()).operation;
    assert.equal(queued.status,'QUEUED');
    assert.equal(queued.progress.pending,6);

    // Change the source after confirmation: the worker must consume the fixed snapshot.
    await assertTenantContext(tenants.A,client=>client.query(`UPDATE competencies SET description='Changed after confirmation' WHERE tenant_id=$1 AND id=$2`,[tenants.A,competency]));
    // Inject one deterministic database failure in the third item without altering source data.
    await assertTenantContext(tenants.A,async client=>{
      await client.query("SELECT set_config('app.actor_id',$1,true)",[actors.adminA.id]);
      const row=(await client.query(`SELECT id,snapshot_payload FROM academic_rollover_items
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND resource_type='LEARNING_OBJECTIVE'`,[tenants.A,actors.adminA.id,preview.id])).rows[0];
      const snapshot=row.snapshot_payload;snapshot.source.text=null;
      await client.query(`UPDATE academic_rollover_items SET snapshot_payload=$4::jsonb,snapshot_hash=$5 WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$6`,
        [tenants.A,actors.adminA.id,preview.id,JSON.stringify(snapshot),hash(snapshot),row.id]);
    });
    const dispatched=await dispatchNext();
    const partial=dispatched.result as any;
    assert.equal(partial.status,'PARTIAL');
    const partialRead=await fetch(baseUrl+`/api/v1/academic/rollovers/${preview.id}`,{headers});
    assert.equal(partialRead.status,200);
    const receipt=(await partialRead.json()).preview;
    assert.equal(receipt.progress.completed,2,'los dos componentes confirmados antes del fallo se conservan: '+JSON.stringify(receipt.items));
    assert.equal(receipt.progress.failed,1);
    await assertTenantContext(tenants.A,client=>client.query(`UPDATE competencies SET description='Edited by teacher before retry' WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target]));

    await assertTenantContext(tenants.A,async client=>{
      const destination=await client.query(`SELECT c.description AS competency_description,co.id AS concept_id,o.id AS objective_id
        FROM competencies c CROSS JOIN concepts co CROSS JOIN learning_objectives o
        WHERE c.tenant_id=$1 AND c.offering_id=$2 AND co.tenant_id=$1 AND co.offering_id=$2 AND o.tenant_id=$1 AND o.offering_id=$2`,[tenants.A,target]);
      assert.equal(destination.rowCount,0,'el objetivo fallido no creó fila huérfana');
      const copied=(await client.query(`SELECT id,description FROM competencies WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target])).rows;
      assert.equal(copied.length,1);
      assert.equal(copied[0].description,'Edited by teacher before retry','el retry conserva el borrador curricular ya editado por el docente');
      const copiedConcept=(await client.query(`SELECT r.competency_id FROM concepts c JOIN competency_concepts r ON r.tenant_id=c.tenant_id AND r.subject_id=c.subject_id AND r.offering_scope_key=c.offering_scope_key AND r.concept_id=c.id
        WHERE c.tenant_id=$1 AND c.offering_id=$2`,[tenants.A,target])).rows[0];
      assert.equal(copiedConcept.competency_id,copied[0].id,'el enlace N:M apunta a la competencia destino');
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM workshop_assignments WHERE tenant_id=$1 AND workshop_id=$2`,[tenants.A,target])).rows[0].count,0);
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM enrollments WHERE tenant_id=$1 AND section_id IN (SELECT id FROM class_sections WHERE offering_id=$2)`,[tenants.A,target])).rows[0].count,0);
    });

    await assertTenantContext(tenants.A,async client=>{
      await client.query("SELECT set_config('app.actor_id',$1,true)",[actors.adminA.id]);
      const row=(await client.query(`SELECT id,snapshot_payload FROM academic_rollover_items
        WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND resource_type='LEARNING_OBJECTIVE'`,[tenants.A,actors.adminA.id,preview.id])).rows[0];
      const snapshot=row.snapshot_payload;snapshot.source.text='Objective captured before confirmation';
      await client.query(`UPDATE academic_rollover_items SET snapshot_payload=$4::jsonb,snapshot_hash=$5 WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND id=$6`,
        [tenants.A,actors.adminA.id,preview.id,JSON.stringify(snapshot),hash(snapshot),row.id]);
    });
    const retryResponse=await fetch(baseUrl+`/api/v1/academic/rollovers/${preview.id}/retry`,{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08b_retry_'+suffix,expectedRevision:receipt.revision,manifestHash:preview.manifestHash
    })});
    assert.equal(retryResponse.status,202);
    const retry=RolloverCommandResponseSchema.parse(await retryResponse.json()).operation;
    assert.equal(retry.status,'QUEUED');
    const resumed=await dispatchNext();
    const completed=resumed.result as any;
    const complete=(await (await fetch(baseUrl+`/api/v1/academic/rollovers/${preview.id}`,{headers})).json()).preview;
    assert.equal(completed.status,'COMPLETED','el outbox institucional alcanzó el handler: '+JSON.stringify({completed,items:complete.items}));
    const duplicateHandler=registered.get(resumed.job.queue)!;
    const duplicate=await duplicateHandler({id:'ha08b_duplicate_'+crypto.randomUUID(),data:resumed.job.data}) as any;
    assert.equal(duplicate.status,'COMPLETED','redelivery tras commit lee el recibo sin volver a copiar');
    assert.equal(complete.status,'COMPLETED');
    assert.deepEqual(complete.progress,{total:6,completed:6,failed:0,pending:0,cancelled:0,retryable:0});
    await assertTenantContext(tenants.A,async client=>{
      await client.query("SELECT set_config('app.actor_id',$1,true)",[actors.adminA.id]);
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM competencies WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target])).rows[0].count,1);
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM concepts WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target])).rows[0].count,1);
      assert.equal((await client.query(`SELECT text FROM learning_objectives WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target])).rows[0].text,'Objective captured before confirmation');
      const inheritedDraft=(await client.query(`SELECT d.id,d.status,d.source_workshop_id,d.base_published_version,d.config
        FROM workshop_drafts d WHERE d.tenant_id=$1 AND d.offering_id=$2 AND d.source_workshop_id=$3`,[tenants.A,target,workshop])).rows[0];
      assert.ok(inheritedDraft,'la versión publicada se conserva como borrador revisable');
      assert.notEqual(inheritedDraft.status,'PUBLISHED');
      assert.equal(inheritedDraft.base_published_version,1);
      const targetCompetency=(await client.query(`SELECT id FROM competencies WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,target])).rows[0].id;
      assert.deepEqual(inheritedDraft.config.competencyIds,[targetCompetency],'el borrador remapea la referencia curricular a la oferta destino');
      const inheritedTutor=(await client.query(`SELECT id,status,is_default FROM subject_tutor_profiles WHERE tenant_id=$1 AND offering_id=$2 AND id<>$3`,[tenants.A,target,tutor])).rows;
      assert.equal(inheritedTutor.length,1);
      assert.equal(inheritedTutor[0].status,'DRAFT');
      assert.equal(inheritedTutor[0].is_default,false,'la copia no activa un tutor ni suplanta el predeterminado');
      assert.equal((await client.query(`SELECT count(*)::int AS count FROM class_sections WHERE tenant_id=$1 AND offering_id=$2 AND teacher_id IS NULL`,[tenants.A,target])).rows[0].count,1,'la sección heredada no conserva docente ni matrículas');
      assert.equal((await client.query(`SELECT status FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND resource_type='LEARNING_OBJECTIVE'`,[tenants.A,actors.adminA.id,preview.id])).rows[0].status,'COMPLETED');
      assert.equal((await client.query(`SELECT attempts FROM academic_rollover_items WHERE tenant_id=$1 AND actor_id=$2 AND operation_id=$3 AND resource_type='LEARNING_OBJECTIVE'`,[tenants.A,actors.adminA.id,preview.id])).rows[0].attempts,2,'el recibo registra el intento fallido y la reanudación');
    });

    // A second operation exercises cancellation while a resource transaction is in flight.
    const cancelSource=`ha08c_src_${suffix}`,cancelTarget=`ha08c_dst_${suffix}`,cancelSubject=`ha08c_subject_${suffix}`;
    const cancelCompetency=`ha08c_comp_${suffix}`,cancelConcept=`ha08c_concept_${suffix}`;
    await assertTenantContext(tenants.A,async client=>{
      await client.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits) VALUES($1,$2,$3,$4,'HA08c cancellation subject',3)`,
        [cancelSubject,tenants.A,academic.facultyA,`H08C${suffix.slice(0,8)}`]);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
        VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'PREPARING',1,$5,$6,$6)`,
        [cancelSource,tenants.A,cancelSubject,academic.periodA1,actors.adminA.id,now,cancelTarget,academic.periodA2]);
      await client.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08c competency','Copy in flight',$4,'RESOLVED')`,[cancelCompetency,tenants.A,cancelSubject,cancelSource]);
      await client.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution)
        VALUES($1,$2,$3,'HA08c concept','Must remain pending',$4,'RESOLVED')`,[cancelConcept,tenants.A,cancelSubject,cancelSource]);
      await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id)
        VALUES($1,$2,$3,$4,$5)`,[tenants.A,cancelSubject,`OFFER:${cancelSource}`,cancelCompetency,cancelConcept]);
    });
    const cancelPreviewResponse=await fetch(baseUrl+'/api/v1/academic/rollovers/preview',{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08c_preview_'+suffix,sourceOfferingId:cancelSource,targetOfferingId:cancelTarget,
      selection:{curriculum:true,publishedWorkshops:false,tutorProfiles:false,knowledgeBindings:false,drafts:false,sections:false}
    })});
    assert.equal(cancelPreviewResponse.status,201);
    const cancelPreview=RolloverPreviewResponseSchema.parse(await cancelPreviewResponse.json()).preview;
    assert.equal(cancelPreview.progress.total,2);
    const cancelExecuteResponse=await fetch(baseUrl+`/api/v1/academic/rollovers/${cancelPreview.id}/execute`,{method:'POST',headers,body:JSON.stringify({
      requestId:'ha08c_execute_'+suffix,expectedRevision:cancelPreview.revision,manifestHash:cancelPreview.manifestHash
    })});
    assert.equal(cancelExecuteResponse.status,202);
    const cancelQueued=RolloverCommandResponseSchema.parse(await cancelExecuteResponse.json()).operation;
    const cancelBody={requestId:'ha08c_cancel_'+suffix,expectedRevision:cancelQueued.revision,manifestHash:cancelPreview.manifestHash,reason:'El docente decidió detener la herencia.'};
    const unauthorizedCancel=await fetch(baseUrl+`/api/v1/academic/rollovers/${cancelPreview.id}/cancel`,{method:'POST',headers:{...headers,Authorization:'Bearer '+tokens.teacherA},body:JSON.stringify(cancelBody)});
    assert.equal(unauthorizedCancel.status,403,'un docente no puede cancelar la operación del administrador');

    let runningHandler:Promise<any>|undefined,cancelResponsePromise:Promise<Response>|undefined;
    await assertTenantContext(tenants.A,async client=>{
      await client.query('LOCK TABLE competencies IN SHARE MODE');
      runningHandler=dispatchNext();
      let insertBlocked=false;
      for(let attempt=0;attempt<80&&!insertBlocked;attempt++){
        const blocked=await client.query(`SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid=l.relation
          JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname=current_schema() AND c.relname='competencies'
          AND NOT l.granted LIMIT 1`);
        insertBlocked=Boolean(blocked.rowCount);
        if(!insertBlocked)await client.query('SELECT pg_sleep(0.025)');
      }
      assert.equal(insertBlocked,true,'el worker ya inició el recurso y espera el lock de prueba');
      cancelResponsePromise=fetch(baseUrl+`/api/v1/academic/rollovers/${cancelPreview.id}/cancel`,{method:'POST',headers,body:JSON.stringify(cancelBody)});
      let cancelWaiting=false;
      for(let attempt=0;attempt<80&&!cancelWaiting;attempt++){
        const waiting=await client.query(`SELECT count(DISTINCT pid)::int AS count FROM pg_locks
          WHERE NOT granted AND pid<>pg_backend_pid()`);
        cancelWaiting=Number(waiting.rows[0]?.count||0)>=2;
        if(!cancelWaiting)await client.query('SELECT pg_sleep(0.025)');
      }
      assert.equal(cancelWaiting,true,'la solicitud de cancelación espera a que cierre la transacción del recurso en curso');
    });
    assert.ok(runningHandler&&cancelResponsePromise);
    const cancelResponse=await cancelResponsePromise!;
    assert.ok([200,202].includes(cancelResponse.status),'la cancelación responde con estado final o aceptación: '+await cancelResponse.clone().text());
    const cancelReceipt=RolloverCommandResponseSchema.parse(await cancelResponse.json()).operation;
    assert.ok(['RUNNING','CANCELLED'].includes(cancelReceipt.status),'el recibo refleja la cancelación solicitada o ya liquidada');
    assert.equal(cancelReceipt.cancelRequested,true);
    const sameCancel=await fetch(baseUrl+`/api/v1/academic/rollovers/${cancelPreview.id}/cancel`,{method:'POST',headers,body:JSON.stringify(cancelBody)});
    assert.ok([200,202].includes(sameCancel.status),'repetir la misma cancelación devuelve aceptación o recibo final');
    await runningHandler!;
    const cancelledReceipt=(await (await fetch(baseUrl+`/api/v1/academic/rollovers/${cancelPreview.id}`,{headers})).json()).preview;
    assert.equal(cancelledReceipt.status,'CANCELLED');
    assert.equal(cancelledReceipt.progress.completed,1,'el recurso cuya transacción ya estaba en curso se conserva');
    assert.equal(cancelledReceipt.progress.cancelled,1,'el siguiente recurso queda cancelado y separado de completados');
    assert.equal(cancelledReceipt.progress.pending,0);
    assert.equal(cancelledReceipt.progress.retryable,0);
    await assertTenantContext(tenants.A,async client=>{
      const audit=(await client.query(`SELECT action,correlation_id,metadata FROM audit_events WHERE tenant_id=$1 AND entity_id=$2`,[tenants.A,cancelPreview.id])).rows;
      assert.equal(audit.length,1,'la cancelación idempotente genera un único evento de auditoría');
      assert.equal(audit[0].action,'ACADEMIC_ROLLOVER_CANCEL_REQUESTED');
      assert.equal(audit[0].correlation_id,cancelBody.requestId);
      const targetConcept=(await client.query(`SELECT count(*)::int AS count FROM concepts WHERE tenant_id=$1 AND offering_id=$2`,[tenants.A,cancelTarget])).rows[0].count;
      assert.equal(targetConcept,0,'el componente pendiente no se copia al destino');
    });
  });
  assert.equal(cleanup.schemaDropped,true);
  assert.equal(cleanup.deletedFixtureTenants,2);
});
