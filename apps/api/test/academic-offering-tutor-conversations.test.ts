import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { SubjectTutorService } from '../src/application/subject-tutor.ts';
import { TutorRuntime } from '../src/application/tutor-runtime.js';

const TEST_URL=process.env.TEST_DATABASE_URL;
const now=()=>Date.now();

test('HA06b-T01: conversations, history and turn idempotency stay inside one academic offering', {timeout:180000}, async()=>{
  let providerCalls=0;
  const runtime=new TutorRuntime({
    retrieve:async()=>({knowledgeMode:'AI_ONLY',retrieved:[],coverage:0,ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:false,refusalMessage:''}),
    dispatch:async()=>{providerCalls++;return {status:'COMPLETED',modelMetadata:{provider:'fixture'},output:{reply:JSON.stringify({reply:'Respuesta aislada',action:'socratic_question',sourceIds:[]})}};}
  } as any);
  await withTestDb(async pool=>{
    const suffix=crypto.randomBytes(5).toString('hex'),at=now();
    const f={tenant:`ha06b_t_${suffix}`,rival:`ha06b_r_${suffix}`,admin:`ha06b_admin_${suffix}`,teacher:`ha06b_teacher_${suffix}`,student:`ha06b_student_${suffix}`,rivalStudent:`ha06b_rs_${suffix}`,faculty:`ha06b_fac_${suffix}`,rivalFaculty:`ha06b_rfac_${suffix}`,subject:`ha06b_sub_${suffix}`,rivalSubject:`ha06b_rsub_${suffix}`,periodA:`ha06b_pa_${suffix}`,periodB:`ha06b_pb_${suffix}`,rivalPeriod:`ha06b_rp_${suffix}`,offeringA:`ha06b_oa_${suffix}`,offeringB:`ha06b_ob_${suffix}`,rivalOffering:`ha06b_ro_${suffix}`,sectionA:`ha06b_sa_${suffix}`,sectionB:`ha06b_sb_${suffix}`,rivalSection:`ha06b_rsx_${suffix}`,profileA:`ha06b_ta_${suffix}`,profileB:`ha06b_tb_${suffix}`,rivalProfile:`ha06b_rt_${suffix}`};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$1,$1,$2,$3,$3),($4,$4,$4,$5,$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,at,f.rival,`${f.rival}.fixture.invalid`]);
    for(const [id,tenant,role] of [[f.admin,f.tenant,'admin'],[f.teacher,f.tenant,'docente'],[f.student,f.tenant,'estudiante'],[f.rivalStudent,f.rival,'estudiante']] as const)
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$1,$4,'local','ACTIVE',$5)`,[id,tenant,`${id}@fixture.invalid`,role,at]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$1,$1),($3,$4,$3,$3)`,[f.faculty,f.tenant,f.rivalFaculty,f.rival]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,'HA06B','Conversaciones por edición',3,'{}'),($4,$5,$6,'RIVAL','Materia rival',3,'{}')`,[f.subject,f.tenant,f.faculty,f.rivalSubject,f.rival,f.rivalFaculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$3,'Periodo A',false,$5,$6),($2,$3,'Periodo B',false,$5,$6),($4,$7,'Rival',false,$5,$6)`,[f.periodA,f.periodB,f.tenant,f.rivalPeriod,at,at+86400000,f.rival]);
    await pool.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2),($3,'ACTIVE',1,$2)`,[f.tenant,at,f.rival]);
    await pool.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
      ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6),($9,$10,$11,$12,'ACTIVE',1,$13,$6,$6)`,
      [f.offeringA,f.tenant,f.subject,f.periodA,f.admin,at,f.offeringB,f.periodB,f.rivalOffering,f.rival,f.rivalSubject,f.rivalPeriod,f.rivalStudent]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES
      ($1,$2,$3,'A',$4,'{}',$5,30,0,$6,'RESOLVED'),($7,$2,$3,'B',$8,'{}',$5,30,0,$9,'RESOLVED'),($10,$11,$12,'R',$13,'{}',$14,30,0,$15,'RESOLVED')`,
      [f.sectionA,f.tenant,f.subject,f.periodA,f.teacher,f.offeringA,f.sectionB,f.periodB,f.offeringB,f.rivalSection,f.rival,f.rivalSubject,f.rivalPeriod,f.rivalStudent,f.rivalOffering]);
    await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,section_id,status,enrolled_at,offering_id,scope_resolution) VALUES
      ($1,$2,$3,$4,$5,'ACTIVE',$6,$7,'RESOLVED'),($8,$2,$3,$4,$9,'ACTIVE',$6,$10,'RESOLVED'),($11,$12,$13,$14,$15,'ACTIVE',$6,$16,'RESOLVED')`,
      [`ha06b_ea_${suffix}`,f.tenant,f.student,f.subject,f.sectionA,at,f.offeringA,`ha06b_eb_${suffix}`,f.sectionB,f.offeringB,`ha06b_er_${suffix}`,f.rival,f.rivalStudent,f.rivalSubject,f.rivalSection,f.rivalOffering]);
    const config={knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],objective:'Objetivo del tutor',concepts:'Concepto',tutorRules:[],hintGenerationMode:'HYBRID',language:'es',prerequisites:'',explainWhen:'Al necesitar orientación',feedbackPolicy:'Feedback formativo',adaptationPolicy:'Ajuste gradual',interactionPolicy:'Pregunta orientadora',outOfScope:'Fuera de alcance',hintsPolicy:'Pistas graduales'};
    for(const [profile,tenant,subject,offering,creator] of [[f.profileA,f.tenant,f.subject,f.offeringA,f.teacher],[f.profileB,f.tenant,f.subject,f.offeringB,f.teacher],[f.rivalProfile,f.rival,f.rivalSubject,f.rivalOffering,f.rivalStudent]] as const){
      await pool.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,offering_id,scope_resolution)
        VALUES($1,$2,$3,'Daniela','ACTIVE',TRUE,1,$4,$5,$5,'SUBJECT','TEACHER','ALL_SUBJECT',$6,'RESOLVED')`,[profile,tenant,subject,creator,at,offering]);
      await pool.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at) VALUES($1,$2,$3,1,$4::jsonb,$5,$6)`,
        [tenant,subject,profile,JSON.stringify(config),creator,at]);
    }

    const service=new SubjectTutorService(pool as any,runtime as any);
    const student={tenantId:f.tenant,userId:f.student,role:'estudiante'};
    const teacher={tenantId:f.tenant,userId:f.teacher,role:'docente'};
    const rivalStudent={tenantId:f.rival,userId:f.rivalStudent,role:'estudiante'};
    const conversationA=await service.startConversation(student,f.subject,f.profileA,f.offeringA);
    const conversationB=await service.startConversation(student,f.subject,f.profileB,f.offeringB);
    assert.notEqual(conversationA.conversationId,conversationB.conversationId,'recursante opens independent tutor conversations for both periods');
    assert.deepEqual([conversationA.offeringId,conversationB.offeringId],[f.offeringA,f.offeringB]);
    const savedScopes=await pool.query(`SELECT id,offering_id,scope_resolution,offering_scope_key FROM subject_tutor_conversations WHERE tenant_id=$1 AND user_id=$2 ORDER BY offering_id`,[f.tenant,f.student]);
    assert.deepEqual(savedScopes.rows.map((r:any)=>[r.offering_id,r.scope_resolution,r.offering_scope_key]),[[f.offeringA,'RESOLVED',`OFFER:${f.offeringA}`],[f.offeringB,'RESOLVED',`OFFER:${f.offeringB}`]]);
    assert.equal((await service.history(student,f.subject,conversationA.conversationId)).offeringId,f.offeringA,'own history is resolved from the durable conversation even if the UI omitted offeringId');
    await assert.rejects(service.startConversation(rivalStudent,f.subject,f.profileA,f.offeringA),{code:'TUTOR_NOT_FOUND'},'another tenant cannot resolve a tutor profile');
    const wrongScopeRequest=`ha06b_wrong_${crypto.randomUUID()}`;
    await assert.rejects(service.chat(student,f.subject,'respuesta',conversationB.conversationId,undefined,wrongScopeRequest,'SUBJECT_TUTOR',f.offeringA),{code:'CONVERSATION_SCOPE_MISMATCH'});
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[f.tenant,f.student,wrongScopeRequest])).rows[0].n,0,'authorization and offer mismatch are checked before claiming the durable turn');

    const teacherConversationA=await service.startConversation(teacher,f.subject,f.profileA,f.offeringA);
    const teacherConversationB=await service.startConversation(teacher,f.subject,f.profileB,f.offeringB);
    const scopedRequest=`ha06b_turn_${crypto.randomUUID()}`;
    const completed=await service.chat(teacher,f.subject,'respuesta del docente',teacherConversationA.conversationId,f.profileA,scopedRequest,'SUBJECT_TUTOR',f.offeringA);
    assert.equal(completed.reply,'Respuesta aislada');
    const historyA=await service.history(teacher,f.subject,teacherConversationA.conversationId,undefined,f.offeringA);
    const operation=await pool.query(`SELECT response_json FROM subject_tutor_turn_operations
      WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[f.tenant,f.teacher,scopedRequest]);
    assert.equal(operation.rows[0].response_json.assistantMessageId,historyA.messages[1].id);
    assert.deepEqual(historyA.messages[1].referencedSources||[],[],'AI-only replies remain uncited');
    await assert.rejects(service.history(teacher,f.subject,teacherConversationA.conversationId,undefined,f.offeringB),{code:'CONVERSATION_SCOPE_MISMATCH'});
    await assert.rejects(service.history(student,f.subject,teacherConversationA.conversationId,undefined,f.offeringA),{code:'CONVERSATION_NOT_FOUND'});
    assert.deepEqual((await service.history(teacher,f.subject,teacherConversationB.conversationId,undefined,f.offeringB)).messages,[]);
    assert.equal((await service.turnStatus(teacher,f.subject,scopedRequest,f.offeringA)).status,'COMPLETED');
    await assert.rejects(service.turnStatus(teacher,f.subject,scopedRequest,f.offeringB),{code:'TURN_NOT_FOUND'});
    await assert.rejects(service.chat(teacher,f.subject,'respuesta del docente',teacherConversationB.conversationId,f.profileB,scopedRequest,'SUBJECT_TUTOR',f.offeringB),{code:'TURN_IDEMPOTENCY_CONFLICT'});
    assert.equal(providerCalls,1,'a request key cannot replay a turn into a different offering');
    await pool.query(`UPDATE enrollments SET status='INACTIVE' WHERE tenant_id=$1 AND student_id=$2 AND offering_id=$3`,[f.tenant,f.student,f.offeringA]);
    assert.equal((await service.history(student,f.subject,conversationA.conversationId)).offeringId,f.offeringA,'historical own conversation stays readable after enrollment ends');
    const inactiveRequest=`ha06b_inactive_${crypto.randomUUID()}`;
    await assert.rejects(service.chat(student,f.subject,'respuesta nueva',conversationA.conversationId,undefined,inactiveRequest,'SUBJECT_TUTOR',f.offeringA),{code:'NOT_FOUND'});
    assert.equal((await pool.query(`SELECT count(*)::int AS n FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[f.tenant,f.student,inactiveRequest])).rows[0].n,0,'closed access does not create a turn operation or call the provider');
    assert.equal(providerCalls,1,'blocked student attempts do not add provider calls');

    // A new version in B cites one verified course source. Once the associated
    // bindings are revoked, neither the current library nor the turn may show it.
    const source=await service.addSource(teacher,f.subject,{title:'Guía de la edición B',
      content:'Texto sintético autorizado solo para la segunda edición.',offeringId:f.offeringB});
    const draft=await service.saveConfig(teacher,f.subject,{...config,knowledgeMode:'HYBRID',knowledgeSourceIds:[source.id]},f.profileB);
    await service.activateDraft(teacher,f.subject,f.profileB,Number(draft.draft.revision),crypto.randomUUID());
    const current=await service.startConversation(student,f.subject,f.profileB,f.offeringB);
    const cited=new SubjectTutorService(pool as any,{respondFormative:async()=>({
      reply:'Revisa la unidad.',action:'socratic_question',sourceIds:[source.id],referencedSources:['Guía de la edición B'],generatedBy:'llm'
    })} as any);
    await cited.chat(student,f.subject,'¿Qué debo revisar?',current.conversationId,f.profileB,crypto.randomUUID(),'SUBJECT_TUTOR',f.offeringB);
    const historyB=()=>service.history(student,f.subject,current.conversationId,undefined,f.offeringB);
    assert.deepEqual((await historyB()).messages[1].referencedSources,['Guía de la edición B']);
    await assert.rejects(service.history(student,f.subject,current.conversationId,undefined,f.offeringA),{code:'CONVERSATION_SCOPE_MISMATCH'});
    await pool.query(`UPDATE knowledge_source_bindings SET binding_status='REVOKED'
      WHERE tenant_id=$1 AND subject_id=$2 AND offering_id=$3 AND source_id=$4`,[f.tenant,f.subject,f.offeringB,source.id]);
    const revoked=await historyB();
    assert.deepEqual(revoked.sources,[]);
    assert.deepEqual(revoked.messages[1].referencedSources||[],[]);
  },{testUrl:TEST_URL});
});
