import test from 'node:test';
import { PedagogicalWelcomeService } from '../dist/application/authoring/pedagogical-welcome.service.js';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import { AuthoringDraftService } from '../dist/application/authoring/draft-service.js';
import { AuthoringGenerationService } from '../dist/application/authoring/generation.service.js';
import { PgAuthoringOperationRepository } from '../dist/infrastructure/pg/authoring-operation.repo.js';

const TEST_URL=process.env.TEST_DATABASE_URL;

test('HA05a-T01: autoría, lista y snapshot de recuperación quedan ligados a la edición', { timeout: 180000 }, async () => {
  assert.equal(process.env.TEST_DATABASE_URL,TEST_URL);
  assert.equal(process.env.DATABASE_URL,TEST_URL);
  assert.equal(process.env.AI_MODE,'simulated');
  await withTestDb(async pool => {
    const {f,suffix}=await seedAuthoringOffers(pool);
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

async function seedAuthoringOffers(pool:any){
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
    return {f,suffix};
}

test('R7-I03: reasignar la sección durante una generación y recuperar su recibo sin duplicar el cambio', {timeout:120000},async()=>{
  assert.equal(process.env.AI_MODE,'simulated');
  await withTestDb(async pool=>{
    const {f,suffix}=await seedAuthoringOffers(pool);
    await seedTenantAiConfig(pool,f.tenant,{activeProvider:'mock',monthlyTokenLimit:5000000,monthlyBudgetUsd:500,tokensPerMinute:5000000});
    const actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
    const replacement={...actor,userId:'teacher_next_'+suffix};
    await pool.query("INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES($1,$2,$3,'Suplente','docente','local','ACTIVE',$4)",
      [replacement.userId,f.tenant,replacement.userId+'@fixture.invalid',Date.now()]);
    const drafts=new AuthoringDraftService(pool);
    const queue=new PgAuthoringOperationRepository(pool);
    const initial=new AuthoringGenerationService(pool);
    const config={schemaVersion:2,creationMode:'MANUAL',objective:'Determinar el dominio de una función.',
      knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],rubricCriteria:[{id:'r',name:'Justificación',weight:100,desc:'Explica la restricción.'}],
      phases:[{name:'Análisis',items:[{id:'q1',question:'¿Cuál es el dominio de 1/x?',hints:['Lee la expresión.','Examina el divisor.','Justifica la condición.']}]}]};
    const draft=await drafts.create(actor,{subjectId:f.subject,offeringId:f.offeringA,title:'Dominio',config,publication:{}});
    const op=await initial.generate(actor,draft.id,{scope:'HINTS',instruction:'Una pista para el dominio',expectedRevision:draft.revision,
      idempotencyKey:'r7-i03-'+suffix,deferExecution:true});
    const claim=await queue.claimPending(f.tenant,op.id);
    assert.ok(claim.claimed&&claim.operation&&claim.token);
    const reassign=async(userId:string)=>{
      const res=await pool.query('UPDATE class_sections SET teacher_id=$3 WHERE tenant_id=$1 AND id=$2',[f.tenant,f.sectionA,userId]);
      assert.equal(res.rowCount,1);
    };
    await reassign(replacement.userId);
    const phases=structuredClone(config.phases);
    phases[0].items[0].hints[1]='¿Cuándo se anula el denominador?';
    assert.ok(await queue.updateIfPending({...claim.operation,workerClaimToken:claim.token,status:'COMPLETED',stage:'COMPLETED',
      candidate:{phases},updatedAt:Date.now()}));
    const apply=(svc:AuthoringGenerationService)=>svc.applyCandidate(actor,draft.id,op.id,draft.revision,false,undefined,undefined,[{questionId:'q1',index:1}]);
    await assert.rejects(()=>initial.getOperation(replacement,op.id),(e:any)=>e.status===404);
    await assert.rejects(()=>apply(initial),(e:any)=>e.status===404);
    assert.equal((await queue.findById(f.tenant,op.id))?.appliedRevision??null,null);
    const untouched=await drafts.get(actor,draft.id);
    assert.equal(untouched.revision,draft.revision);
    assert.deepEqual(untouched.config.phases,draft.config.phases);
    await reassign(f.teacher);
    await apply(new AuthoringGenerationService(pool));
    const replay=await apply(new AuthoringGenerationService(pool));
    assert.equal(replay.revision,draft.revision+1);
    const saved=await drafts.get(actor,draft.id);
    assert.equal(saved.revision,replay.revision);
    assert.deepEqual(saved.config.phases[0].items[0].hints,phases[0].items[0].hints);
    assert.equal((await queue.findById(f.tenant,op.id))?.appliedRevision,saved.revision);
  });
});

test('R7-I01: cuatro familias se conservan por ID en dos instituciones y dos ediciones con los mismos títulos', {timeout:120000},async()=>{
  await withTestDb(async pool=>{
    const service=new AuthoringDraftService(pool);
    const contexts=[];
    for(const campus of [1,2]){
      const {f}=await seedAuthoringOffers(pool);
      const actor={tenantId:f.tenant,userId:f.teacher,role:'docente'};
      for(const offeringId of [f.offeringA,f.offeringB]){
        const links={competencyIds:['cp_'+offeringId],conceptIds:['co_'+offeringId],learningObjectiveIds:['ob_'+offeringId],curriculumCriterionIds:['cl_'+offeringId]};
        const args=[f.tenant,f.subject,offeringId];
        await pool.query(`INSERT INTO competencies(id,tenant_id,subject_id,offering_id,scope_resolution,name) VALUES($1,$2,$3,$4,'RESOLVED','Interpretación')`,[links.competencyIds[0],...args]);
        await pool.query(`INSERT INTO concepts(id,tenant_id,subject_id,offering_id,scope_resolution,name,description) VALUES($1,$2,$3,$4,'RESOLVED','Dominio','Campo de definición')`,[links.conceptIds[0],...args]);
        await pool.query(`INSERT INTO learning_objectives(id,tenant_id,subject_id,offering_id,scope_resolution,text) VALUES($1,$2,$3,$4,'RESOLVED','Leer una representación')`,[links.learningObjectiveIds[0],...args]);
        await pool.query(`INSERT INTO curriculum_criteria(id,tenant_id,subject_id,offering_id,scope_resolution,text) VALUES($1,$2,$3,$4,'RESOLVED','Justifica la inclusión de los extremos')`,[links.curriculumCriterionIds[0],...args]);
        const config={schemaVersion:2,creationMode:'MANUAL',knowledgeMode:'AI_ONLY',knowledgeSourceIds:[],competencyIds:links.competencyIds,curriculumFocus:links,
          phases:[{name:'Lectura',items:[
            {id:'absent',question:'Describe los ejes.'},
            {id:'empty',question:'Identifica el origen.',curriculum:{competencyIds:[],learningObjectiveIds:[],conceptIds:[],curriculumCriterionIds:[]}},
            {id:'part',question:'Analiza el dominio.',curriculum:{conceptIds:links.conceptIds},proposedCurriculum:{competencyIds:links.competencyIds}},
            {id:'all',question:'Justifica cada extremo.',curriculum:links},
          ]}]};
        const payload={subjectId:f.subject,offeringId,title:'Lectura de gráficas',config,publication:{}};
        const draft=await service.create(actor,payload);
        const saved=await service.get(actor,draft.id);
        assert.equal(saved.offeringId,offeringId);
        assert.deepEqual(saved.config.curriculumFocus,links);
        const items=saved.config.phases[0].items;
        assert.equal(Object.hasOwn(items[0],'curriculum'),false);
        assert.deepEqual(items.map((item:any)=>item.curriculum),config.phases[0].items.map(item=>item.curriculum));
        assert.deepEqual(items[2].proposedCurriculum,{competencyIds:links.competencyIds});
        contexts.push({actor,payload,links,saved,campus,section:offeringId===f.offeringA?f.sectionA:f.sectionB});
      }
    }
    for(const [index,current] of contexts.entries()){
      const {actor,payload,links,saved}=current;
      const other=contexts[index^2];
      await assert.rejects(()=>service.get(other.actor,saved.id),(err:any)=>err.status===404);
      for(const foreign of [contexts[index^1],other]){
        for(const key of Object.keys(links)){
          const config=structuredClone(payload.config);
          config.phases[0].items[3].curriculum=structuredClone(links);
          Object.assign(config.phases[0].items[3].curriculum,{[key]:Reflect.get(foreign.links,key)});
          await assert.rejects(()=>service.create(actor,{...payload,config}),(err:any)=>err.code==='DRAFT_REFERENCE_INVALID');
        }
      }
      const updated=await service.update(actor,saved.id,{...payload,title:'Lectura de gráficas · revisión',expectedRevision:saved.revision});
      await assert.rejects(()=>service.update(actor,saved.id,{...payload,title:'Versión obsoleta',expectedRevision:saved.revision}),(err:any)=>err.status===409);
      const final=await service.get(actor,saved.id);
      assert.equal(final.revision,updated.revision);assert.equal(final.title,'Lectura de gráficas · revisión');
      assert.deepEqual(final.config.phases,saved.config.phases);
      const language=['es','en','fr','pt'][index];
      const assessed={...links,criterionIds:['crit']};
      const config={...payload.config,academicContext:{subjectId:payload.subjectId,gradeLevel:'Pregrado'},language,objective:'Justificar la inclusión de los extremos de un intervalo.',
        rubricCriteria:[{id:'crit',name:'Justificación',weight:100,desc:'Identifica el extremo incluido con evidencia.'}],
        phases:[{name:'Lectura',items:[{id:'all',curriculum:assessed,maxPoints:100,question:'¿Qué extremo de [1,3) pertenece al intervalo? Justifica con su notación.',
          expectedSolution:'El 1 pertenece por el corchete izquierdo y el 3 no pertenece por el paréntesis.',
          hints:['Localiza ambos extremos.','Compara los símbolos.','El corchete y el paréntesis expresan condiciones distintas.']}]}]};
      const publication={targetSectionIds:[current.section],isGraded:false,weight:0,evalMode:'Manual',dueDate:Date.now()+3600000};
      let version=await service.update(actor,final.id,{...payload,publication,config,expectedRevision:final.revision});
      for(const number of [1,2]){
        const opening=['Vamos a leer intervalos.','Let us read intervals.','Lisons les intervalles.','Vamos ler intervalos.'][index];
        version=(await new PedagogicalWelcomeService(pool).saveManual(actor,version.id,{expectedRevision:version.revision,opening})).draft;
        const reviewed=await service.review(actor,version.id,version.revision,'TEACHER');
        const approved=await service.approve(actor,version.id,reviewed.revision,reviewed.contentHash);
        const published=await service.publish(actor,version.id,approved.revision);
        assert.equal(published.approvedDraftHash,reviewed.contentHash);
        assert.equal(published.assignments.length,1);
        const snapshot=(await pool.query('SELECT config FROM workshop_versions WHERE workshop_id=$1 AND tenant_id=$2 AND version_number=$3',
          [published.workshopId,actor.tenantId,number])).rows[0].config;
        assert.equal(snapshot.language,language);
        assert.deepEqual(snapshot.phases[0].items[0].curriculum,assessed);
        assert.deepEqual(snapshot.curriculumFocus,links);
        await assert.rejects(()=>service.fromPublished(other.actor,published.workshopId,number));
        if(number===1){
          const copy=await service.fromPublished(actor,published.workshopId,1);
          assert.equal(copy.offeringId,saved.offeringId);
          assert.deepEqual(copy.config.phases[0].items[0].curriculum,assessed);
          version=await service.update(actor,copy.id,{...payload,publication,config:copy.config,title:'Lectura de gráficas 2',expectedRevision:copy.revision});
        }
      }
    }
  });
});
