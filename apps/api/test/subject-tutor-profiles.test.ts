import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { SubjectTutorService } from '../src/application/subject-tutor.ts';
import { TutorRuntime } from '../src/application/tutor-runtime.ts';
import { CourseKnowledgeService } from '../src/application/course-knowledge.service.ts';

const TEST_URL=process.env.TEST_DATABASE_URL;
const now=Date.now();
const config=(knowledgeMode:string,objective:string,knowledgeSourceIds:string[]=[])=>({
  knowledgeMode,knowledgeSourceIds,objective,concepts:'Fracciones',tutorRules:[],language:'es'
});

test('HA06a-T02: legacy subject tutors share course sources through independent selections and keep histories and pinned config versions isolated', {timeout:60000}, async()=>{
  const seen:any[]=[],dispatches:any[]=[];
  const runtime=new TutorRuntime({
    retrieve:async input=>{
      const cfg=input.workshopVersion.config,ids=cfg.knowledgeSourceIds||[];
      const strictBlocked=cfg.knowledgeMode==='STRICT_DOCS'&&!ids.length;
      return {knowledgeMode:cfg.knowledgeMode,retrieved:strictBlocked?[]:ids.map((sourceId:string)=>({id:`chunk_${sourceId}`,sourceId,sourceTitle:`Fuente ${sourceId}`,title:`Fuente ${sourceId}`,content:`CONTENIDO_${sourceId}`,verified:true,score:1})),coverage:ids.length?1:0,ragContextBlock:'Fixture controlado',governanceClause:'Fuentes de prueba',isBlockedByStrictDocs:strictBlocked,refusalMessage:'Sin fuente autorizada.'};
    },
    dispatch:async request=>{
      const input=JSON.parse(request.input.prompt);dispatches.push(input);seen.push({config:input.objective,studentMessage:input.studentMessage,sourceIds:input.retrieved.map((source:any)=>source.sourceId)});
      if(input.studentMessage==='Proveedor incierto')throw Object.assign(new Error('simulated timeout'),{code:'TIMEOUT'});
      return {status:'COMPLETED',modelMetadata:{provider:'fixture'},output:{reply:JSON.stringify({reply:`${input.objective}|${input.studentMessage}`,action:'socratic_question',sourceIds:input.retrieved.map((source:any)=>source.sourceId)})}};
    }
  });

  await withTestDb(async (pool,{platformSchemaName})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),tenant=`profile_tenant_${suffix}`,otherTenant=`profile_rival_${suffix}`;
    const teacher=`teacher_${suffix}`,student=`student_${suffix}`,peer=`peer_${suffix}`,rivalStudent=`rival_student_${suffix}`;
    const faculty=`faculty_${suffix}`,rivalFaculty=`rival_faculty_${suffix}`,period=`period_${suffix}`;
    const subject=`subject_${suffix}`,otherSubject=`other_subject_${suffix}`,rivalSubject=`rival_subject_${suffix}`;
    for(const [id,slug] of [[tenant,tenant],[otherTenant,otherTenant]]) await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$2,$2,'fixture.invalid',$3,$3)`,[id,slug,now]);
    for(const [id,tid,role] of [[teacher,tenant,'docente'],[student,tenant,'estudiante'],[peer,tenant,'estudiante'],[rivalStudent,otherTenant,'estudiante']])
      await pool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,$4,$5,'local','ACTIVE',$6)`,[id,tid,`${id}@fixture.invalid`,id,role,now]);
    await pool.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,$3),($4,$5,$6,$6)`,[faculty,tenant,faculty,rivalFaculty,otherTenant,rivalFaculty]);
    await pool.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config) VALUES($1,$2,$3,$1,'Perfilado',3,'{}'),($4,$2,$3,$4,'Otra asignatura',3,'{}'),($5,$6,$7,$5,'Rival',3,'{}')`,[subject,tenant,faculty,otherSubject,rivalSubject,otherTenant,rivalFaculty]);
    await pool.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES($1,$2,$1,TRUE,$3,$4)`,[period,tenant,now-10000,now+100000]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'A',$4,'{}',$5)`,[`section_${suffix}`,tenant,subject,period,teacher]);
    await pool.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id) VALUES($1,$2,$3,'B',$4,'{}',$5)`,[`other_section_${suffix}`,tenant,otherSubject,period,teacher]);
    for(const [user,tid,sub] of [[student,tenant,subject],[peer,tenant,subject],[rivalStudent,otherTenant,rivalSubject]])
      await pool.query(`INSERT INTO enrollments(id,tenant_id,student_id,subject_id,status,enrolled_at) VALUES($1,$2,$3,$4,'ACTIVE',$5)`,[`enrollment_${user}`,tid,user,sub,now]);

    const service=new SubjectTutorService(pool as any,runtime as any),teacherP={tenantId:tenant,userId:teacher,role:'docente'},studentP={tenantId:tenant,userId:student,role:'estudiante'};
    const defaults=await service.listTutors(teacherP,subject),defaultTutor=defaults.tutors.find((item:any)=>item.isDefault);
    assert.ok(defaultTutor,'new subject receives its default profile');
    const legacyScope=await pool.query('SELECT offering_id,scope_resolution FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[tenant,subject,defaultTutor.id]);
    assert.deepEqual(legacyScope.rows,[{offering_id:null,scope_resolution:'LEGACY_TEMPLATE'}],'the existing default remains the explicit legacy template when offeringId is omitted');
    const saveAndActivate=async(cfg:any,tutorId?:string)=>{
      const profileId=tutorId||defaultTutor.id;
      const saved=await service.saveConfig(teacherP,subject,cfg,tutorId);
      const draft=await service.getDraft(teacherP,subject,profileId);
      return service.activateDraft(teacherP,subject,profileId,Number(draft.draft.revision),crypto.randomUUID());
    };
    const savedDefaultDraft=await service.saveConfig(teacherP,subject,config('HYBRID','Tutor A'));
    assert.equal(savedDefaultDraft.profile.status,'DRAFT','saving a configuration does not activate the tutor');
    assert.equal((await service.listTutors(teacherP,subject)).tutors.find((item:any)=>item.id===defaultTutor.id).status,'DRAFT');
    const savedDefault=await service.activateDraft(teacherP,subject,defaultTutor.id,Number((await service.getDraft(teacherP,subject,defaultTutor.id)).draft.revision),crypto.randomUUID());
    const second=await service.createTutor(teacherP,subject,{name:'Tutor B'});
    assert.equal(second.profile.status,'DRAFT');
    await saveAndActivate(config('AI_ONLY','Tutor B'),second.profile.id);

    const sourceA=await service.addSource(teacherP,subject,{title:'Fuente A',type:'Guía',reference:'A',content:'CONTENIDO AUTORIZADO DEL TUTOR A PARA PRUEBA.'});
    const sourceB=await service.addSource(teacherP,subject,{title:'Fuente B',type:'Guía',reference:'B',content:'CONTENIDO AUTORIZADO DEL TUTOR B PARA PRUEBA.'},second.profile.id);
    assert.ok(sourceA.ingestionId,'La carga de texto deja recibo durable de incorporación.');
    assert.equal(sourceA.llmCalls,0,'La carga de una fuente no llama al proveedor LLM.');
    const sourceAReplay=await service.addSource(teacherP,subject,{title:'Fuente A',type:'Guía',reference:'A',content:'CONTENIDO AUTORIZADO DEL TUTOR A PARA PRUEBA.'});
    assert.equal(sourceAReplay.id,sourceA.id,'El contenido de curso repetido se reutiliza.');
    assert.equal(sourceAReplay.reused,true);
    const privateSource=await service.addSource(teacherP,subject,{title:'Clave privada',type:'Guía',reference:'Evaluación',content:'CONTENIDO PRIVADO DE EVALUACIÓN PARA PRUEBA.'});
    await pool.query(`INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,binding_type,use_purpose,created_by,created_at)
      VALUES($1,$2,$3,$4,$5,'REFERENCE','PRIVATE_REFERENCE',$6,$7)`,[`private_binding_${suffix}`,tenant,subject,privateSource.id,defaultTutor.id,teacher,now]);
    const privateCatalog=await service.getConfig(teacherP,subject,second.profile.id);
    assert.equal(privateCatalog.sources.find((item:any)=>item.id===privateSource.id).tutorSelectable,false);
    await assert.rejects(service.saveConfig(teacherP,subject,config('HYBRID','No exponer material privado',[privateSource.id]),second.profile.id),{code:'SOURCE_NOT_AUTHORIZED'});
    await saveAndActivate(config('HYBRID','Tutor A',[sourceA.id]));
    await saveAndActivate(config('HYBRID','Tutor B',[sourceB.id]),second.profile.id);
    await saveAndActivate(config('HYBRID','Tutor B puede reutilizar la fuente del curso',[sourceA.id]),second.profile.id);
    await saveAndActivate(config('HYBRID','Tutor B',[sourceB.id]),second.profile.id);
    const sourceAUsage=await new CourseKnowledgeService(pool as any).getSourceUsage(teacherP,subject,sourceA.id);
    assert.ok(sourceAUsage.usages.some((usage:any)=>usage.consumerType==='TUTOR'),'El repositorio reporta la selección actual del tutor.');
    assert.ok(sourceAUsage.historical.some((usage:any)=>usage.consumerType==='TUTOR_VERSION'),'El repositorio muestra versiones históricas que fijaron la fuente.');
    const sourceARevision=await service.addSource(teacherP,subject,{title:'Fuente A revisión',type:'Guía',reference:'A · revisión 2',content:'CONTENIDO AMPLIADO DE LA FUENTE A PARA UNA NUEVA REVISIÓN.',supersedesSourceId:sourceA.id});
    assert.notEqual(sourceARevision.id,sourceA.id,'Una revisión genera una identidad de contenido nueva.');
    const revisionRow=await pool.query('SELECT supersedes_source_id FROM knowledge_sources WHERE tenant_id=$1 AND subject_id=$2 AND id=$3',[tenant,subject,sourceARevision.id]);
    assert.equal(revisionRow.rows[0].supersedes_source_id,sourceA.id,'La revisión conserva el vínculo a la versión anterior.');
    await assert.rejects(service.saveConfig(teacherP,otherSubject,config('HYBRID','Cruce entre asignaturas',[sourceA.id]),undefined),{code:'SOURCE_NOT_AUTHORIZED'});

    const firstConversation=await service.startConversation(studentP,subject,defaultTutor.id);
    const secondConversation=await service.startConversation(studentP,subject,second.profile.id);
    const firstTurn=await service.chat(studentP,subject,'Pregunta A',firstConversation.conversationId,undefined,'turn_request_first_a');
    const secondTurn=await service.chat(studentP,subject,'Pregunta B',secondConversation.conversationId);
    assert.equal(firstTurn.reply,'Tutor A|Pregunta A');
    assert.equal(secondTurn.reply,'Tutor B|Pregunta B');
    const dispatchCountAfterFirst=dispatches.length;
    const replayedTurn=await service.chat(studentP,subject,'Pregunta A',firstConversation.conversationId,undefined,'turn_request_first_a');
    assert.equal(replayedTurn.reply,firstTurn.reply);
    assert.equal(replayedTurn.replayed,true);
    assert.equal(dispatches.length,dispatchCountAfterFirst,'same request ID recovers the persisted reply without a second provider call');
    const receiptRows=async()=>pool.query(`SELECT interaction_id,origin,period_resolution FROM "${platformSchemaName}".student_interaction_receipts WHERE tenant_id=$1 ORDER BY accepted_at,interaction_id`,[tenant]);
    const acceptedReceipts=await receiptRows();
    assert.equal(acceptedReceipts.rows.length,2,'two accepted student tutor turns create two durable receipts');
    assert.ok(acceptedReceipts.rows.every((row:any)=>row.origin==='TUTOR'&&row.period_resolution==='NO_ACTIVE_PERIOD'));
    assert.equal((await pool.query(`SELECT count(*)::int AS count FROM "${platformSchemaName}".license_activations WHERE tenant_id=$1`,[tenant])).rows[0].count,0,
      'without a confirmed license period, accepted tutor turns remain auditable but unassigned');
    assert.equal((await service.turnStatus(studentP,subject,'turn_request_first_a')).status,'COMPLETED');
    await assert.rejects(service.chat(studentP,subject,'Texto distinto',firstConversation.conversationId,undefined,'turn_request_first_a'),{code:'TURN_IDEMPOTENCY_CONFLICT'});
    await assert.rejects(service.chat(studentP,subject,'Proveedor incierto',firstConversation.conversationId,undefined,'turn_request_uncertain'),{code:'AI_UNAVAILABLE'});
    const uncertainCalls=dispatches.length;
    assert.equal((await service.turnStatus(studentP,subject,'turn_request_uncertain')).status,'UNKNOWN');
    await assert.rejects(service.chat(studentP,subject,'Proveedor incierto',firstConversation.conversationId,undefined,'turn_request_uncertain'),{code:'TURN_RESULT_UNKNOWN'});
    assert.equal(dispatches.length,uncertainCalls,'uncertain provider result cannot be replayed as a new paid call');
    assert.deepEqual(seen.at(-3).sourceIds,[sourceA.id]);
    assert.deepEqual(seen.at(-2).sourceIds,[sourceB.id]);

    const oldVersion=Number((await service.getDraft(teacherP,subject,second.profile.id)).profile.currentVersionNumber);
    await service.saveConfig(teacherP,subject,config('HYBRID','Tutor B nueva versión',[sourceB.id]),second.profile.id);
    assert.equal(Number((await service.getDraft(teacherP,subject,second.profile.id)).profile.currentVersionNumber),oldVersion,'editing an active tutor leaves the student-facing version unchanged');
    const beforePreview=(await service.history(studentP,subject,secondConversation.conversationId)).messages.length;
    const receiptsBeforePreview=(await receiptRows()).rows.length;
    const preview=await service.createPreview(teacherP,subject,second.profile.id);
    assert.equal(preview.draftRevision,Number((await service.getDraft(teacherP,subject,second.profile.id)).draft.revision));
    const previewTurn=await service.previewTurn(teacherP,subject,second.profile.id,preview.previewId,{requestId:'preview_request_01',studentMessage:'Prueba desde el borrador'});
    assert.equal(previewTurn.reply,'Tutor B nueva versión|Prueba desde el borrador','teacher preview invokes runtime with the saved draft config');
    assert.equal((await service.previewTurn(teacherP,subject,second.profile.id,preview.previewId,{requestId:'preview_request_01',studentMessage:'Prueba desde el borrador'})).replayed,true);
    const previewState=await service.getPreview(teacherP,subject,second.profile.id,preview.previewId);
    assert.equal(previewState.messages.length,2);
    assert.equal(previewState.turns[0].status,'COMPLETED');
    assert.equal((await service.history(studentP,subject,secondConversation.conversationId)).messages.length,beforePreview,'preview never writes into academic conversation history');
    assert.equal((await receiptRows()).rows.length,receiptsBeforePreview,'teacher preview, including its replay, never creates a student license receipt');
    const beforeUncertainPreviewCalls=dispatches.length;
    await assert.rejects(service.previewTurn(teacherP,subject,second.profile.id,preview.previewId,{requestId:'preview_request_02',studentMessage:'Proveedor incierto'}),{code:'AI_UNAVAILABLE'});
    assert.equal((await service.getPreview(teacherP,subject,second.profile.id,preview.previewId)).turns.at(-1).status,'UNKNOWN');
    await assert.rejects(service.previewTurn(teacherP,subject,second.profile.id,preview.previewId,{requestId:'preview_request_02',studentMessage:'Proveedor incierto'}),{code:'TUTOR_PREVIEW_RESULT_UNKNOWN'});
    assert.equal(dispatches.length,beforeUncertainPreviewCalls+1,'an uncertain preview result cannot trigger a duplicate provider request');
    await assert.rejects(service.getPreview({tenantId:tenant,userId:peer,role:'estudiante'},subject,second.profile.id,preview.previewId),{code:'FORBIDDEN'});
    const oldSessionTurn=await service.chat(studentP,subject,'Sigo con B',secondConversation.conversationId);
    assert.equal(oldSessionTurn.reply,'Tutor B|Sigo con B','existing session keeps its pinned version');
    const beforeActivationConversation=await service.startConversation(studentP,subject,second.profile.id);
    assert.equal((await service.chat(studentP,subject,'Antes de activar',beforeActivationConversation.conversationId)).reply,'Tutor B|Antes de activar','new sessions keep using the active version until explicit activation');
    const pendingDraft=await service.getDraft(teacherP,subject,second.profile.id),requestId=crypto.randomUUID();
    const activated=await service.activateDraft(teacherP,subject,second.profile.id,Number(pendingDraft.draft.revision),requestId);
    const activationReplay=await service.activateDraft(teacherP,subject,second.profile.id,Number(pendingDraft.draft.revision),requestId);
    assert.equal(activationReplay.replayed,true,'activation replay returns the committed result');
    assert.equal(activationReplay.profile.currentVersionNumber,activated.profile.currentVersionNumber,'replay does not create a second version');
    const newConversation=await service.startConversation(studentP,subject,second.profile.id);
    const newSessionTurn=await service.chat(studentP,subject,'Nuevo B',newConversation.conversationId);
    assert.equal(newSessionTurn.reply,'Tutor B nueva versión|Nuevo B','new session uses the latest version');

    const strict=await service.createTutor(teacherP,subject,{name:'Tutor solo con fuentes'});
    await service.saveConfig(teacherP,subject,config('STRICT_DOCS','No improvisar'),strict.profile.id);
    await assert.rejects(service.activateDraft(teacherP,subject,strict.profile.id,Number((await service.getDraft(teacherP,subject,strict.profile.id)).draft.revision),crypto.randomUUID()),{code:'TUTOR_NOT_READY'});

    const firstHistory=await service.history(studentP,subject,firstConversation.conversationId);
    const secondHistory=await service.history(studentP,subject,secondConversation.conversationId);
    assert.equal(firstHistory.tutor?.id,defaultTutor.id);
    assert.deepEqual(firstHistory.messages.map((m:any)=>m.content),['Pregunta A','Tutor A|Pregunta A']);
    assert.deepEqual(secondHistory.messages.map((m:any)=>m.content),['Pregunta B','Tutor B|Pregunta B','Sigo con B','Tutor B|Sigo con B']);
    // H23. Reopening must restore only the verified citations of each response.
    assert.deepEqual(firstHistory.messages.map((m:any)=>m.referencedSources||[]),[[],['Fuente A']]);
    assert.deepEqual(secondHistory.messages.map((m:any)=>m.referencedSources||[]),[[],['Fuente B'],[],['Fuente B']]);
    const replyId=firstHistory.messages[1].id;
    const record=await pool.query(`SELECT response_json FROM subject_tutor_turn_operations
      WHERE tenant_id=$1 AND user_id=$2 AND request_id='turn_request_first_a'`,[tenant,student]);
    const stored=record.rows[0].response_json;
    assert.equal(stored.assistantMessageId,replyId);
    const replaceTurn=async(value:any)=>pool.query(`UPDATE subject_tutor_turn_operations SET response_json=$3::jsonb
      WHERE tenant_id=$1 AND user_id=$2 AND request_id='turn_request_first_a'`,[tenant,student,JSON.stringify(value)]);
    const citations=async()=> (await service.history(studentP,subject,firstConversation.conversationId)).messages[1].referencedSources||[];
    await replaceTurn({...stored,assistantMessageId:undefined});
    assert.deepEqual(await citations(),[],'unlinked history is never inferred from content, role or timestamp');
    await replaceTurn({...stored,sourceIds:[sourceB.id,privateSource.id],referencedSources:['Forbidden']});
    assert.deepEqual(await citations(),[],'out-of-profile or private references are excluded');
    await replaceTurn(stored);
    await pool.query('UPDATE knowledge_sources SET verified=FALSE WHERE tenant_id=$1 AND id=$2',[tenant,sourceA.id]);
    assert.deepEqual(await citations(),[],'losing verification immediately removes the reference');
    await pool.query('UPDATE knowledge_sources SET verified=TRUE WHERE tenant_id=$1 AND id=$2',[tenant,sourceA.id]);
    assert.deepEqual(await citations(),['Fuente A']);
    assert.equal((await service.history({tenantId:tenant,userId:peer,role:'estudiante'},subject,secondConversation.conversationId).catch((err:any)=>err.code)), 'CONVERSATION_NOT_FOUND');
    await assert.rejects(service.history({tenantId:otherTenant,userId:rivalStudent,role:'estudiante'},subject),{code:'NOT_FOUND'});
    assert.equal((await service.history({tenantId:tenant,userId:peer,role:'estudiante'},subject,undefined,second.profile.id)).messages.length,0);
    assert.equal((await service.getConfig(teacherP,subject)).config.knowledgeSourceIds[0],sourceA.id,'legacy config endpoint still resolves to the default profile');
    assert.equal((await service.getConfig(teacherP,subject,second.profile.id)).config.knowledgeSourceIds[0],sourceB.id);
    assert.equal(savedDefault.profile.id,defaultTutor.id);
  },{testUrl:TEST_URL});
});
