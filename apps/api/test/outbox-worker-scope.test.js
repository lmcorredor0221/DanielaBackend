import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { OutboxWorker } from '../dist/jobs/outbox-worker.js';
import { registerBossWorkers } from '../dist/jobs/handlers.js';

test('IM02b-T02: local outbox worker filters tenant/event and registers only allowlisted queues', async () => {
  const records=[
    {id:'event_allowed',tenant_id:'inst_andina',event_type:'evaluate_evidence',payload:{sessionId:'session_a'},retry_count:0,status:'PENDING'},
    {id:'event_other_tenant',tenant_id:'tenant_other',event_type:'evaluate_evidence',payload:{sessionId:'session_b'},retry_count:0,status:'PENDING'},
    {id:'event_other_type',tenant_id:'inst_andina',event_type:'notify',payload:{userId:'user_a'},retry_count:0,status:'PENDING'},
    {id:'event_document',tenant_id:'inst_andina',event_type:'document_ingestion',payload:{ingestionId:'ing_a'},retry_count:0,status:'PENDING'},
    {id:'event_curriculum_import',tenant_id:'inst_andina',event_type:'curriculum_import',payload:{operationId:'cimp_a'},retry_count:0,status:'PENDING'},
    {id:'event_roster_import',tenant_id:'inst_andina',event_type:'roster_import',payload:{jobId:'job_a'},retry_count:0,status:'PENDING'},
    {id:'event_rollover',tenant_id:'inst_andina',event_type:'academic_rollover',payload:{tenantId:'inst_andina',actorId:'admin_a',operationId:'roll_a'},retry_count:0,status:'PENDING'},
    {id:'event_auth_mail',tenant_id:'inst_andina',event_type:'auth_email_delivery',payload:{deliveryId:'delivery_a'},retry_count:0,status:'PENDING'}
  ];
  const calls=[];
  const client={async query(sql,params=[]){
    calls.push({sql,params});
    if(sql.includes('SELECT id, tenant_id, event_type, payload, retry_count FROM outbox_events WHERE')&&!sql.includes('FOR UPDATE')){
      assert.match(sql,/tenant_id=\$1/);assert.match(sql,/event_type=ANY\(\$2::text\[\]\)/);
      return {rows:records.filter(row=>row.status==='PENDING'&&row.tenant_id===params[0]&&params[1].includes(row.event_type)).slice(0,params[2])};
    }
    if(sql==="SELECT current_setting('search_path') AS value")return {rows:[{value:'public'}]};
    if(sql==='SET LOCAL ROLE app_rw'||sql.startsWith('SELECT set_config('))return {rows:[]};
    if(sql.includes('SELECT status FROM tenants WHERE id = $1 FOR SHARE'))return {rows:[{status:'ACTIVE'}]};
    if(sql.includes('SELECT id, tenant_id, event_type, payload, retry_count')&&sql.includes('FOR UPDATE SKIP LOCKED')){
      const row=records.find(entry=>entry.id===params[1]&&entry.status==='PENDING');return {rows:row?[row]:[]};
    }
    if(sql.includes("SET status = 'PUBLISHED'")){const row=records.find(entry=>entry.id===params[2]);row.status='PUBLISHED';return {rowCount:1,rows:[]};}
    if(['BEGIN','BEGIN;','COMMIT','COMMIT;','ROLLBACK','ROLLBACK;'].includes(sql))return {rows:[]};
    throw new Error(`Unexpected query: ${sql}`);
  },release(){}};
  const pool={async connect(){return client;}};
  const sent=[];
  const worker=new OutboxWorker(pool,{async send(queue,data,options){sent.push({queue,data,options});return 'job-id';}},
    {tenantId:'inst_andina',eventTypes:['evaluate_evidence','document_ingestion','curriculum_import','roster_import','academic_rollover'],queuePrefix:'local_inst_andina_',batchSize:10});
  assert.equal(await worker.processBatch(),5);
  assert.deepEqual(sent.map(row=>[row.queue,row.data.eventId]),[['local_inst_andina_evaluate_evidence','event_allowed'],['local_inst_andina_document_ingestion','event_document'],['local_inst_andina_curriculum_import','event_curriculum_import'],['local_inst_andina_roster_import','event_roster_import'],['local_inst_andina_academic_rollover','event_rollover']]);
  assert.equal(sent[1].options.retryLimit,12);assert.equal(sent[1].options.expireInSeconds,1500);
  assert.equal(sent[2].options.retryLimit,12);assert.equal(sent[2].options.expireInSeconds,1500,'curriculum import gets a lease long enough for PDF extraction and model analysis');
  assert.equal(sent[0].options.retryLimit,3);
  assert.equal(records[0].status,'PUBLISHED');assert.equal(records[1].status,'PENDING');assert.equal(records[2].status,'PENDING');
  assert.equal(records[3].status,'PUBLISHED');
  assert.equal(records[4].status,'PUBLISHED','curriculum import remains within the explicitly allowlisted tenant worker');
  assert.equal(records[5].status,'PUBLISHED','roster import remains within the explicitly allowlisted tenant worker');
  assert.equal(records[6].status,'PUBLISHED','academic rollover is dispatched only by the tenant worker');
  assert.equal(records[7].status,'PENDING','auth delivery never enters the tenant outbox worker');

  const created=[],worked=[];
  await registerBossWorkers({async createQueue(queue){created.push(queue);},async work(queue){worked.push(queue);}},
    {eventTypes:['evaluate_evidence','document_ingestion','curriculum_import','roster_import','academic_rollover'],queuePrefix:'local_inst_andina_'});
  assert.deepEqual(created.sort(),['local_inst_andina_document_ingestion','local_inst_andina_evaluate_evidence','local_inst_andina_curriculum_import','local_inst_andina_roster_import','local_inst_andina_academic_rollover'].sort());
  assert.deepEqual(worked.sort(),['local_inst_andina_document_ingestion','local_inst_andina_evaluate_evidence','local_inst_andina_curriculum_import','local_inst_andina_roster_import','local_inst_andina_academic_rollover'].sort());
  const launcher=fs.readFileSync('scripts/demo-local.cjs','utf8');
  assert.match(launcher,/OUTBOX_EVENT_TYPES:workerEvents\.join\(','\).*OUTBOX_QUEUE_PREFIX:'andina_authoring_'/u,
    'el launcher local conserva el nombre de cola para no dejar trabajo pendiente sin consumidor');
  assert.doesNotMatch(launcher,/OUTBOX_TENANT_ID:'inst_andina'/u,
    'el worker institucional no se fija a un tenant');
  assert.match(launcher,/evaluate_evidence/u,'la evaluación de evidencia queda registrada para todos los tenants activos');
});
