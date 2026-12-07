import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AuthoringGenerationService } from '../dist/application/authoring/generation.service.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';

const TEST_URL='postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';

test('HA05a-T01: autoría, lista y snapshot de recuperación quedan ligados a la edición', { timeout: 180000 }, async () => {
  assert.equal(process.env.TEST_DATABASE_URL,TEST_URL);
  assert.equal(process.env.DATABASE_URL,TEST_URL);
  assert.equal(process.env.AI_MODE,'simulated');
  await withTestDb(async pool => {
    const suffix=crypto.randomBytes(5).toString('hex'),now=Date.now();
    const f={tenant:`ha05a_t_${suffix}`,teacher:`ha05a_d_${suffix}`,faculty:`ha05a_f_${suffix}`,subject:`ha05a_s_${suffix}`,
      periodA:`ha05a_pa_${suffix}`,periodB:`ha05a_pb_${suffix}`,offeringA:`ha05a_oa_${suffix}`,offeringB:`ha05a_ob_${suffix}`,
      sectionA:`ha05a_sa_${suffix}`,sectionB:`ha05a_sb_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,now]);
    await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Docente HA05a','docente','local','ACTIVE',$4)`,
      [f.teacher,f.tenant,`${f.teacher}@fixture.invalid`,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'HA05A','Fixture autoría')`,[f.faculty,f.tenant]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
      ($1,$2,'Periodo A',true,$4,$5),($3,$2,'Periodo B',false,$4,$5)`,[f.periodA,f.tenant,f.periodB,now-86400000,now+86400000]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config,grade_level)
      VALUES($1,$2,$3,'HA05A','Materia común',3,'{"knowledgeMode":"AI_ONLY"}','Pregrado')`,[f.subject,f.tenant,f.faculty]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)`,[f.tenant,now]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)`,
      [f.offeringA,f.tenant,f.subject,f.periodA,f.teacher,now,f.offeringB,f.periodB]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution)
      VALUES($1,$2,$3,'Grupo A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'Grupo B',$8,'{}',$5,30,0,$9,'RESOLVED')`,
      [f.sectionA,f.tenant,f.subject,f.periodA,f.teacher,f.offeringA,f.sectionB,f.periodB,f.offeringB]);
    await seedTenantAiConfig(pool,f.tenant,{activeProvider:'mock',monthlyTokenLimit:5000000,monthlyBudgetUsd:500,tokensPerMinute:5000000});

    const actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
    const drafts=new AuthoringDraftService(pool);
    const generation=new AuthoringGenerationService(pool);
    const operations=new PgAuthoringOperationRepository(pool);
    const config=(suffix:string)=>({schemaVersion:2,creationMode:'MANUAL',title:`Taller ${suffix}`,objective:'Explicar una relación matemática.',
      knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],rubricCriteria:[{id:'criterion',name:'Razonamiento',weight:100,desc:'Justifica cada paso.'}],
      phases:[{name:'Fase 1',items:[{id:`question_${suffix}`,question:'¿Cómo justificas el resultado?',hints:['Identifica los datos.','Explica la relación.','Comprueba el resultado.']}]}]});
    const a=await drafts.create(actor,{subjectId:f.subject,offeringId:f.offeringA,title:'Taller A',config:config('A'),publication:{}});
    const b=await drafts.create(actor,{subjectId:f.subject,offeringId:f.offeringB,title:'Taller B',config:config('B'),publication:{}});
    assert.equal(a.offeringId,f.offeringA);
    assert.equal(a.scopeResolution,'RESOLVED');
    assert.equal(b.offeringId,f.offeringB);
    assert.deepEqual((await drafts.list(actor,{subjectId:f.subject,offeringId:f.offeringA})).map(row=>row.id),[a.id]);
    assert.deepEqual((await drafts.list(actor,{subjectId:f.subject,offeringId:f.offeringB})).map(row=>row.id),[b.id]);
    await assert.rejects(()=>drafts.create(actor,{subjectId:f.subject,title:'Falta edición',config:config('missing'),publication:{}}),
      error=>error.code==='ACADEMIC_CONTEXT_REQUIRED');
    const before=await drafts.get(actor,a.id);
    await assert.rejects(()=>drafts.update(actor,a.id,{subjectId:f.subject,offeringId:f.offeringB,title:'Intento de traslado',config:config('move'),publication:{},expectedRevision:a.revision}),
      error=>error.code==='ACADEMIC_CONTEXT_MISMATCH');
    assert.deepEqual(await drafts.get(actor,a.id),before,'rechazar un traslado conserva el borrador y su revisión');

    const operationA=await generation.generate(actor,a.id,{scope:'HINTS',instruction:'Recuperación focal de A',expectedRevision:a.revision,
      idempotencyKey:`ha05a-${suffix}`,deferExecution:true});
    await assert.rejects(()=>generation.generate(actor,b.id,{scope:'HINTS',instruction:'Recuperación focal de B',expectedRevision:b.revision,
      idempotencyKey:`ha05a-${suffix}`,deferExecution:true}),error=>error.code==='OPERATION_KEY_CONTEXT_MISMATCH',
      'una clave reusada entre ediciones se rechaza antes de crear o recuperar otra operación');
    const operationB=await generation.generate(actor,b.id,{scope:'HINTS',instruction:'Recuperación focal de B',expectedRevision:b.revision,
      idempotencyKey:`ha05a-${suffix}-b`,deferExecution:true});
    const snapshotA=await operations.getRequestSnapshot(f.tenant,operationA.id);
    const snapshotB=await operations.getRequestSnapshot(f.tenant,operationB.id);
    assert.equal(snapshotA.draft.offering_id,f.offeringA);
    assert.equal(snapshotA.context.offeringId,f.offeringA);
    assert.equal(snapshotA.hashPayload.offeringId,f.offeringA);
    assert.equal(snapshotB.draft.offering_id,f.offeringB);
    assert.equal(snapshotB.context.offeringId,f.offeringB);
    assert.equal(snapshotB.hashPayload.offeringId,f.offeringB);
    assert.notEqual(operationA.requestHash,operationB.requestHash,'el hash y la idempotencia distinguen ediciones aunque coincida la materia');
  });
});
