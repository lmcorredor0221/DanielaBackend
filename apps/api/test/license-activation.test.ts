import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../src/db/tenant-context.js';
import { recordStudentInteractionAccepted } from '../src/application/licensing/record-student-interaction.js';

const pause=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
const quoted=(name:string)=>`"${name}"`;

test('AP-11-02b accepted interactions are durable, tenant-scoped, idempotent and unique per period/student', {timeout:60000}, async()=>{
  await withTestDb(async(pool,{platformSchemaName})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),tenant=`licact_${suffix}`,otherTenant=`licact_other_${suffix}`;
    const student=`lic_student_${suffix}`,overageStudent=`lic_over_${suffix}`,otherStudent=`lic_other_${suffix}`;
    const actor=`lic_platform_${suffix}`,nowRow=(await pool.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0];
    const now=Number(nowRow.now),control=quoted(platformSchemaName);
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,$1,'fixture.invalid','ACTIVE',$3,$3),($2,$2,$2,'fixture.invalid','ACTIVE',$3,$3)`,[tenant,otherTenant,now]);
    for(const [id,tenantId] of [[student,tenant],[overageStudent,tenant],[otherStudent,otherTenant]])
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,$1,'estudiante','local','ACTIVE',$4)`,[id,tenantId,`${id}@fixture.invalid`,now]);
    await pool.query(`INSERT INTO ${control}.principals(id,username,display_name,role,status,created_at,updated_at)
      VALUES($1,$1,'AP-11-02b fixture','platform_admin','ACTIVE',$2,$2)`,[actor,now]);

    async function period(id:string,startAt:number,endAt:number){
      await pool.query(`INSERT INTO ${control}.tenant_license_periods(tenant_id,id,name,timezone,start_at,end_at,status,version,current_revision,
        created_by_platform_id,created_at,updated_at,confirmed_at)
        VALUES($1,$2,$2,'America/Bogota',$3,$4,'CONFIRMED',1,1,$5,$6,$6,$6)`,[tenant,id,startAt,endAt,actor,now]);
      await pool.query(`INSERT INTO ${control}.tenant_license_period_revisions(tenant_id,license_period_id,version,capacity,unit_price,
        contract_total,currency,tax_basis,effective_at,recorded_at,actor_id,reason)
        VALUES($1,$2,1,1,NULL,NULL,NULL,'NOT_APPLICABLE',$3,$4,$5,'Prueba de activación idempotente')`,[tenant,id,startAt,now,actor]);
    }
    const firstStart=now-60_000,firstEnd=now+2_500,secondEnd=firstEnd+60_000;
    await period(`licp_1_${suffix}`,firstStart,firstEnd);
    await period(`licp_2_${suffix}`,firstEnd,secondEnd);

    const firstId=`workshop_${suffix}_first`,secondId=`tutor_${suffix}_first`;
    const [workshop,tutor]=await Promise.all([
      recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
        {interactionId:firstId,origin:'WORKSHOP',resourceId:`assignment_${suffix}`}),
      recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
        {interactionId:secondId,origin:'TUTOR',resourceId:`tutor_${suffix}`})
    ]);
    assert.ok(workshop&&tutor);
    assert.equal(workshop.licensePeriodId,`licp_1_${suffix}`);
    assert.equal(tutor.licensePeriodId,`licp_1_${suffix}`);
    assert.equal([workshop.activationCreated,tutor.activationCreated].filter(Boolean).length,1,
      'concurrent workshop+tutor first use inserts one student-period activation');

    const replay=await recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
      {interactionId:firstId,origin:'WORKSHOP',resourceId:`assignment_${suffix}`});
    assert.equal(replay?.replayed,true);
    assert.equal(replay?.acceptedAt,workshop.acceptedAt,'replay preserves the original server acceptance time');
    await assert.rejects(recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
      {interactionId:firstId,origin:'WORKSHOP',resourceId:'changed-resource'}),/IDEMPOTENCY_CONFLICT/);

    // A failure after the short acceptance transaction does not erase the durable receipt;
    // safe replay returns it, while the unique activation remains unchanged.
    const postFailureId=`workshop_${suffix}_provider_failure`;
    const acceptedBeforeFailure=await recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:overageStudent,role:'estudiante'},
      {interactionId:postFailureId,origin:'WORKSHOP',resourceId:`assignment_${suffix}`});
    assert.ok(acceptedBeforeFailure?.activationCreated);
    const replayAfterFailure=await recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:overageStudent,role:'estudiante'},
      {interactionId:postFailureId,origin:'WORKSHOP',resourceId:`assignment_${suffix}`});
    assert.equal(replayAfterFailure?.replayed,true);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1 AND license_period_id=$2`,
      [tenant,`licp_1_${suffix}`])).rows[0].count,2,'capacity 1 records overage without blocking a second student');

    assert.equal(await recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'docente'},
      {interactionId:`teacher_${suffix}_preview`,origin:'TUTOR',resourceId:`tutor_${suffix}`}),null,
      'teacher preview actor is excluded by principal role');

    const noPeriod=await recordStudentInteractionAccepted(pool,{tenantId:otherTenant,userId:otherStudent,role:'estudiante'},
      {interactionId:`workshop_${suffix}_unassigned`,origin:'WORKSHOP',resourceId:`assignment_${suffix}`});
    assert.equal(noPeriod?.periodResolution,'NO_ACTIVE_PERIOD');
    assert.equal(noPeriod?.licensePeriodId,null);

    await assert.rejects(withTenant(pool,otherTenant,client=>client.query(
      `SELECT ${control}.platform_record_student_interaction($1,$2,$3,$4,$5,$6,$7)`,
      [tenant,student,`cross_${suffix}_${crypto.randomUUID()}`,'a'.repeat(64),'WORKSHOP',`assignment_${suffix}`,'b'.repeat(64)])),
      /STUDENT_INTERACTION_TENANT_MISMATCH/);
    await assert.rejects(withTenant(pool,tenant,client=>client.query(`SELECT count(*) FROM ${control}.student_interaction_receipts`)),(error:any)=>{
      assert.equal(error.code,'42501',`expected SQL privilege denial, got: ${error.message}`);
      return true;
    },'runtime receives only EXECUTE, not direct receipt reads');

    const columns=(await pool.query(`SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name='student_interaction_receipts'`,[platformSchemaName])).rows.map((r:any)=>r.column_name);
    assert.equal(columns.some((name:string)=>/student_id|email|prompt|content/i.test(name)),false,'receipt contains no direct student PII or prompt text');
    const beforeBoundary=(await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count;
    assert.equal(beforeBoundary,2);

    const dbNow=Number((await pool.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0].now);
    if(dbNow<firstEnd) await pause(firstEnd-dbNow+20);
    const nextPeriod=await recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
      {interactionId:`workshop_${suffix}_next_period`,origin:'WORKSHOP',resourceId:`assignment_${suffix}`});
    assert.equal(nextPeriod?.licensePeriodId,`licp_2_${suffix}`);
    assert.equal(nextPeriod?.activationCreated,true,'the same student consumes one new license in a different period');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count,3);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.student_interaction_receipts WHERE tenant_id=$1`,[tenant])).rows[0].count,4);
  });
});

test('HA10a-T02: period close, rollover and roster insertion do not consume a license; closed offering rejects before licensing', {timeout:60000},async()=>{
  await withTestDb(async(pool,{platformSchemaName})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),tenant=`ha10alic_${suffix}`;
    const student=`ha10alic_student_${suffix}`,admin=`ha10alic_admin_${suffix}`;
    const now=Number((await pool.query('SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint AS now')).rows[0].now);
    const control=quoted(platformSchemaName);
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,$1,'fixture.invalid','ACTIVE',$2,$2)`,[tenant,now]);
    for(const [id,role] of [[student,'estudiante'],[admin,'admin']])
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,[id,tenant,`${id}@fixture.invalid`,role,now]);
    const faculty=`ha10alic_fac_${suffix}`,subject=`ha10alic_sub_${suffix}`,academicPeriod=`ha10alic_period_${suffix}`;
    const offering=`ha10alic_off_${suffix}`,section=`ha10alic_section_${suffix}`;
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at)
      VALUES($1,'ACTIVE',1,$2) ON CONFLICT(tenant_id) DO UPDATE SET offering_mode='ACTIVE',
        offering_revision=academic_tenant_settings.offering_revision+1,updated_at=EXCLUDED.updated_at`,[tenant,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,'Faculty')`,[faculty,tenant,`H${suffix}`]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date,lifecycle_status)
      VALUES($1,$2,$3,TRUE,$4,$5,'ACTIVE')`,[academicPeriod,tenant,`HA10a ${suffix}`,now-1000,now+60000]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name) VALUES($1,$2,$3,$4,'Subject')`,[subject,tenant,faculty,`S${suffix}`]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6)`,[offering,tenant,subject,academicPeriod,admin,now]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,period_id,group_name,schedule,teacher_id,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,'Group A','[]'::jsonb,$5,$6,'RESOLVED')`,[section,tenant,subject,academicPeriod,admin,offering]);

    const before=await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant]);
    assert.equal(before.rows[0].count,0);
    // Simulate a copied roster/enrollment for the next academic cycle: neither
    // importing a student nor creating the next edition is first-use activation.
    const nextPeriod=`ha10alic_next_${suffix}`,nextOffering=`ha10alic_nextoff_${suffix}`;
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date,lifecycle_status)
      VALUES($1,$2,$3,FALSE,$4,$5,'PREPARING')`,[nextPeriod,tenant,`HA10a next ${suffix}`,now+60000,now+120000]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at)
      VALUES($1,$2,$3,$4,'PREPARING',1,$5,$6,$6)`,[nextOffering,tenant,subject,nextPeriod,admin,now]);
    const nextSection=`ha10alic_nextsection_${suffix}`;
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,period_id,group_name,schedule,teacher_id,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,'Group Next','[]'::jsonb,$5,$6,'RESOLVED')`,[nextSection,tenant,subject,nextPeriod,admin,nextOffering]);
    await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED')`,[`ha10alic_enr_${suffix}`,tenant,student,subject,nextSection,now,nextOffering]);
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count,0,
      'rollover and roster import do not activate a license');

    const {AcademicOfferingAccessService}=await import('../dist/application/academic/subject-offering-access.service.js');
    const service=new AcademicOfferingAccessService(pool);
    const principal={tenantId:tenant,userId:admin,role:'admin'} as any;
    const closed=await service.changePeriodLifecycle(principal,academicPeriod,{status:'CLOSED',expectedRevision:1,reason:'Cierre para probar corte'});
    assert.equal(closed.lifecycleStatus,'CLOSED');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count,0,
      'closing a period does not create license activations');
    await assert.rejects(recordStudentInteractionAccepted(pool,{tenantId:tenant,userId:student,role:'estudiante'},
      {interactionId:`ha10alic_interaction_${suffix}`,origin:'WORKSHOP',resourceId:`ha10alic_assignment_${suffix}`,
        academicOperation:{operationKind:'WORKSHOP_TURN',canonicalOperationKey:`turn_${suffix}`,offeringId:offering,
          requestHash:crypto.createHash('sha256').update('request').digest('hex'),snapshotHash:crypto.createHash('sha256').update('snapshot').digest('hex')}}),
      (error:any)=>error.code==='ACADEMIC_PERIOD_CLOSED');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.student_interaction_receipts WHERE tenant_id=$1`,[tenant])).rows[0].count,0,
      'rejected interaction is stopped before the platform licensing RPC');
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM ${control}.license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count,0);
  });
});
