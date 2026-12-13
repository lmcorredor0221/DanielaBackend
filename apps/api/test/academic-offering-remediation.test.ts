import './helpers/safe-test-env.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../src/db/tenant-context.js';
import { CreateRemediationPlanUseCase } from '../src/application/remediation/create-plan.ts';
import { RemediationTutorService, remediationPolicyScopeKey } from '../src/application/remediation/context.ts';
import { GenerateRemediationWorkshopUseCase } from '../src/application/remediation/generate-workshop.ts';
import { AuthoringDraftService } from '../src/application/authoring/draft-service.js';
import { PedagogicalWelcomeService } from '../src/application/authoring/pedagogical-welcome.service.js';
import { TutorRuntime } from '../src/application/tutor-runtime.js';

const TEST_URL=process.env.TEST_DATABASE_URL;
const now=()=>Date.now();

test('HA06c-T01: refuerzo, política, cohorte y borrador conservan el período de origen entre dos ediciones', {timeout:240000}, async()=>{
  assert.equal(remediationPolicyScopeKey('offer_a','RESOLVED'),'OFFER:offer_a');
  assert.equal(remediationPolicyScopeKey(null,'LEGACY_TEMPLATE'),'NULL:LEGACY_TEMPLATE');
  assert.throws(()=>remediationPolicyScopeKey(null,'UNRESOLVED'),{code:'REMEDIATION_SCOPE_UNRESOLVED'});

  await withTestDb(async(pool,{platformSchemaName})=>{
    const suffix=crypto.randomBytes(5).toString('hex'),at=now();
    const f={tenant:`ha06c_t_${suffix}`,teacher:`ha06c_teacher_${suffix}`,student:`ha06c_student_${suffix}`,
      faculty:`ha06c_fac_${suffix}`,subject:`ha06c_sub_${suffix}`,periodA:`ha06c_pa_${suffix}`,periodB:`ha06c_pb_${suffix}`,
      offerA:`ha06c_oa_${suffix}`,offerB:`ha06c_ob_${suffix}`,sectionA:`ha06c_sa_${suffix}`,sectionB:`ha06c_sb_${suffix}`,
      sourceWorkshopA:`ha06c_src_a_${suffix}`,sourceWorkshopB:`ha06c_src_b_${suffix}`,bankWorkshopA:`aa_ha06c_bank_a_${suffix}`,
      bankWorkshopB:`zz_ha06c_bank_b_${suffix}`,sourceAssignmentA:`ha06c_asg_a_${suffix}`,sourceAssignmentB:`ha06c_asg_b_${suffix}`,
      sourceSessionA:`ha06c_ses_a_${suffix}`,sourceSessionB:`ha06c_ses_b_${suffix}`,sourceItemA:`ha06c_item_a_${suffix}`,
      sourceItemB:`ha06c_item_b_${suffix}`,objective:'ha06c_objective_shared',competency:'ha06c_competency_shared',concept:'ha06c_concept_shared'};
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
      VALUES($1,$1,$1,$2,'ACTIVE',$3,$3)`,[f.tenant,`${f.tenant}.fixture.invalid`,at]);
    await withTenant(pool,f.tenant,async client=>{
      await client.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at) VALUES
        ($1,$3,$4,'HA06c docente','docente','local','ACTIVE',$6),($2,$3,$5,'HA06c estudiante','estudiante','local','ACTIVE',$6)`,
        [f.teacher,f.student,f.tenant,`${f.teacher}@fixture.invalid`,`${f.student}@fixture.invalid`,at]);
      await client.query(`INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,'HA06C','Facultad HA06c')`,[f.faculty,f.tenant]);
      await client.query(`INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,grade_level,tutor_config)
        VALUES($1,$2,$3,'HA06C','Materia compartida',3,'Pregrado',$4::jsonb)`,
        [f.subject,f.tenant,f.faculty,JSON.stringify({knowledgeMode:'AI_ONLY',language:'es'})]);
      await client.query(`INSERT INTO academic_tenant_settings(tenant_id,offering_mode,offering_revision,updated_at) VALUES($1,'ACTIVE',1,$2)`,[f.tenant,at]);
      await client.query(`INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date) VALUES
        ($1,$3,'Período A',false,$4,$5),($2,$3,'Período B',false,$4,$5)`,[f.periodA,f.periodB,f.tenant,at-86400000,at+86400000*60]);
      await client.query(`INSERT INTO subject_offerings(id,tenant_id,subject_id,period_id,status,revision,created_by,created_at,updated_at) VALUES
        ($1,$2,$3,$4,'ACTIVE',1,$5,$6,$6),($7,$2,$3,$8,'ACTIVE',1,$5,$6,$6)`,
        [f.offerA,f.tenant,f.subject,f.periodA,f.teacher,at,f.offerB,f.periodB]);
      await client.query(`INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id,capacity,enrolled_count,offering_id,scope_resolution) VALUES
        ($1,$2,$3,'A',$4,'{}',$5,30,1,$6,'RESOLVED'),($7,$2,$3,'B',$8,'{}',$5,30,1,$9,'RESOLVED')`,
        [f.sectionA,f.tenant,f.subject,f.periodA,f.teacher,f.offerA,f.sectionB,f.periodB,f.offerB]);
      const bundles=[
        {offer:f.offerA,section:f.sectionA,source:f.sourceWorkshopA,bank:f.bankWorkshopA,assignment:f.sourceAssignmentA,session:f.sourceSessionA,item:f.sourceItemA,period:f.periodA,competency:`${f.competency}_a`,objective:`${f.objective}_a`,concept:`${f.concept}_a`},
        {offer:f.offerB,section:f.sectionB,source:f.sourceWorkshopB,bank:f.bankWorkshopB,assignment:f.sourceAssignmentB,session:f.sourceSessionB,item:f.sourceItemB,period:f.periodB,competency:`${f.competency}_b`,objective:`${f.objective}_b`,concept:`${f.concept}_b`}
      ];
      for(const bundle of bundles){
        const offeringScopeKey=`OFFER:${bundle.offer}`,criterionId=`ha06c_criterion_${bundle.offer}`;
        await client.query(`INSERT INTO competencies(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,'Competencia HA06c','Razonamiento del fixture',$4,'RESOLVED')`,[bundle.competency,f.tenant,f.subject,bundle.offer]);
        await client.query(`INSERT INTO learning_objectives(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,'Objetivo HA06c',$4,'RESOLVED')`,[bundle.objective,f.tenant,f.subject,bundle.offer]);
        await client.query(`INSERT INTO concepts(id,tenant_id,subject_id,name,description,offering_id,scope_resolution) VALUES($1,$2,$3,'Concepto HA06c','Concepto del fixture',$4,'RESOLVED')`,[bundle.concept,f.tenant,f.subject,bundle.offer]);
        await client.query(`INSERT INTO curriculum_criteria(id,tenant_id,subject_id,text,offering_id,scope_resolution) VALUES($1,$2,$3,'Criterio HA06c',$4,'RESOLVED')`,[criterionId,f.tenant,f.subject,bundle.offer]);
        await client.query(`INSERT INTO objective_competencies(tenant_id,subject_id,offering_scope_key,objective_id,competency_id) VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,offeringScopeKey,bundle.objective,bundle.competency]);
        await client.query(`INSERT INTO competency_concepts(tenant_id,subject_id,offering_scope_key,competency_id,concept_id) VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,offeringScopeKey,bundle.competency,bundle.concept]);
        await client.query(`INSERT INTO objective_concepts(tenant_id,subject_id,offering_scope_key,objective_id,concept_id) VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,offeringScopeKey,bundle.objective,bundle.concept]);
        await client.query(`INSERT INTO criterion_competencies(tenant_id,subject_id,offering_scope_key,criterion_id,competency_id) VALUES($1,$2,$3,$4,$5)`,[f.tenant,f.subject,offeringScopeKey,criterionId,bundle.competency]);
        for(const [workshop,title] of [[bundle.source,`Fuente ${bundle.offer}`],[bundle.bank,`Banco ${bundle.offer}`]] as const){
          await client.query(`INSERT INTO workshops(id,tenant_id,subject_id,title,status,published_version_number,config,offering_id,scope_resolution)
            VALUES($1,$2,$3,$4,'PUBLISHED',1,$5::jsonb,$6,'RESOLVED')`,
            [workshop,f.tenant,f.subject,title,JSON.stringify({knowledgeMode:'AI_ONLY',knowledgeSourceIds:[]}),bundle.offer]);
          await client.query(`INSERT INTO workshop_versions(tenant_id,id,workshop_id,version_number,created_at,created_by_id,change_note,config,tutor_prompt_spec,evaluator_prompt_spec)
            VALUES($1,$2,$3,1,$4,$5,'fixture',$6::jsonb,'','')`,
            [f.tenant,`wv_${workshop}`,workshop,at,f.teacher,JSON.stringify({knowledgeMode:'AI_ONLY',knowledgeSourceIds:[]})]);
        }
        const curriculum={competencyIds:[bundle.competency],learningObjectiveIds:[bundle.objective],conceptIds:[bundle.concept],curriculumCriterionIds:[criterionId],criterionIds:['crit1']};
        await client.query(`INSERT INTO workshop_version_items(tenant_id,workshop_id,version_number,item_id,subject_id,phase_index,item_index,max_points,config)
          VALUES($1,$2,1,$3,$4,0,0,10,$5::jsonb),($1,$6,1,$7,$4,0,0,10,$8::jsonb)`,
          [f.tenant,bundle.source,bundle.item,f.subject,JSON.stringify({question:`Pregunta origen ${bundle.offer}`,curriculum}),bundle.bank,`bank_item_${bundle.offer}`,JSON.stringify({
            question:`Pregunta aprobada de ${bundle.offer}`,expectedSolution:'Procedimiento y resultado esperados',
            hints:['Identifica el dato relevante del problema.','Relaciona el dato con la propiedad que estudias.','Comprueba el resultado con un paso verificable.'],
            maxPoints:10,curriculum})]);
        await client.query(`INSERT INTO workshop_assignments(id,tenant_id,workshop_id,section_id,published_version_number,weight,is_graded,eval_mode,min_confidence,due_date,status)
          VALUES($1,$2,$3,$4,1,0,false,'Híbrida',75,$5,'PUBLISHED')`,
          [bundle.assignment,f.tenant,bundle.source,bundle.section,at+86400000]);
        await client.query(`INSERT INTO learning_sessions(id,tenant_id,student_id,assignment_id,workshop_version_number,status,started_at,last_activity_at,version,scoring_policy,policy_snapshot,log)
          VALUES($1,$2,$3,$4,1,'COMPLETED',$5,$5,1,'QUESTION_HELP_V1',$6::jsonb,'[]')`,
          [bundle.session,f.tenant,f.student,bundle.assignment,at,JSON.stringify({policy:{helpFactorsBps:[10000,8000,6000,4000]}})]);
        await client.query(`INSERT INTO workshop_item_results(tenant_id,session_id,workshop_id,version_number,item_id,status,cycle_index,highest_delivered_level,revision,max_points,points,updated_at)
          VALUES($1,$2,$3,1,$4,'INCORRECT_EXHAUSTED',3,3,1,10,0,$5)`,[f.tenant,bundle.session,bundle.source,bundle.item,at]);
        const config={enabled:true,autoAssignConfirmedGaps:true,requireTeacherReview:false,maxActivePerStudent:1,
          readinessThresholdBps:bundle.offer===f.offerA?9500:8500,minIndependentChecks:1,cohortMinLearners:2,cohortMinPrevalenceBps:2000};
        await client.query(`INSERT INTO subject_tutor_reinforcement_policies(tenant_id,subject_id,revision,config,updated_by,updated_at,offering_id,scope_resolution)
          VALUES($1,$2,1,$3::jsonb,$4,$5,$6,'RESOLVED')`,[f.tenant,f.subject,JSON.stringify(config),f.teacher,at,bundle.offer]);
      }
    });

    const createPlan=new CreateRemediationPlanUseCase(pool as any);
    const planA=await createPlan.execute(f.tenant,f.sourceSessionA);
    const planB=await createPlan.execute(f.tenant,f.sourceSessionB);
    assert.ok(planA&&planB);
    assert.equal(planA!.gaps.length,1);
    assert.equal(planB!.gaps.length,1);
    assert.equal(planA!.policySnapshot.tutorScope.offeringId,f.offerA);
    assert.equal(planB!.policySnapshot.tutorScope.offeringId,f.offerB);

    const scopedAssignments=await withTenant(pool,f.tenant,client=>client.query(`SELECT a.id,a.source_plan_id,a.offering_id,a.offering_scope_key,p.id AS profile_id,p.offering_id AS profile_offering_id
      FROM subject_tutor_assignments a JOIN subject_tutor_profiles p ON p.tenant_id=a.tenant_id AND p.subject_id=a.subject_id AND p.id=a.profile_id
      WHERE a.tenant_id=$1 AND a.source_plan_id=ANY($2::varchar[]) ORDER BY a.offering_id`,[f.tenant,[planA!.id,planB!.id]]));
    assert.equal(scopedAssignments.rowCount,2,'cada edición debe crear una asignación aunque el límite por estudiante sea uno');
    assert.deepEqual(scopedAssignments.rows.map((r:any)=>[r.offering_id,r.profile_offering_id]),[[f.offerA,f.offerA],[f.offerB,f.offerB]]);
    assert.notEqual(scopedAssignments.rows[0].profile_id,scopedAssignments.rows[1].profile_id,'períodos distintos no comparten perfil de refuerzo');
    const cohorts=await withTenant(pool,f.tenant,client=>client.query(`SELECT c.section_id,c.period_id,cs.offering_id,c.learner_count,c.denominator_count
      FROM subject_tutor_reinforcement_cohorts c JOIN class_sections cs ON cs.tenant_id=c.tenant_id AND cs.id=c.section_id
      WHERE c.tenant_id=$1 ORDER BY cs.offering_id`,[f.tenant]));
    assert.deepEqual(cohorts.rows.map((r:any)=>[r.offering_id,r.period_id]),[[f.offerA,f.periodA],[f.offerB,f.periodB]],'los estados de cohorte conservan sección y período independientes');

    const runtime=new TutorRuntime({
      retrieve:async()=>({knowledgeMode:'AI_ONLY',retrieved:[],coverage:0,ragContextBlock:'',governanceClause:'',isBlockedByStrictDocs:false,refusalMessage:''}),
      dispatch:async(input:any)=>{const prompt=JSON.parse(input.input.prompt);return {status:'COMPLETED',modelMetadata:{provider:'fixture'},output:{reply:JSON.stringify({reply:'Buen avance; revisa un paso más.',action:'socratic_question',sourceIds:[],
        check:{objectiveId:prompt.formativeAssessment.objectiveId,achievementBps:9000,independence:'INDEPENDENT',evidenceSummary:'Explicación independiente del procedimiento.',isTransferCheck:false}})}}}
    } as any);
    const tutor=new RemediationTutorService(pool as any,runtime);
    const actor={tenantId:f.tenant,userId:f.student,role:'estudiante'};
    const turnA=await tutor.executeTurn(actor,planA!.id,{studentMessage:'Explico el procedimiento del período A.'},`ha06c_turn_a_${suffix}`);
    const turnB=await tutor.executeTurn(actor,planB!.id,{studentMessage:'Explico el procedimiento del período B.'},`ha06c_turn_b_${suffix}`);
    assert.equal(turnA.learningState?.stage,'PRACTICE','la política de A exige 9500 bps y no se satisface con 9000');
    assert.equal(turnB.learningState?.stage,'READY','la política de B exige 8500 bps y sí se satisface con 9000');
    const policySnapshots=await withTenant(pool,f.tenant,client=>client.query(`SELECT a.offering_id,ls.state_snapshot->>'thresholdBps' AS threshold
      FROM subject_tutor_learning_states ls JOIN subject_tutor_assignments a ON a.tenant_id=ls.tenant_id AND a.id=ls.assignment_id
      WHERE a.tenant_id=$1 ORDER BY a.offering_id`,[f.tenant]));
    assert.deepEqual(policySnapshots.rows.map((r:any)=>[r.offering_id,Number(r.threshold)]),[[f.offerA,9500],[f.offerB,8500]],'el tutor lee la política exacta de cada período');
    const receiptsBeforeGeneration=Number((await pool.query(`SELECT count(*)::int AS count FROM \"${platformSchemaName}\".student_interaction_receipts WHERE tenant_id=$1`,[f.tenant])).rows[0].count);

    // Testeamos el generador de banco con sustitutos locales de bienvenida/revisión:
    // el camino no invoca proveedores y conserva la aprobación docente pendiente.
    const originalWelcome=PedagogicalWelcomeService.prototype.generate;
    const originalReview=AuthoringDraftService.prototype.review;
    PedagogicalWelcomeService.prototype.generate=async(actor:any,draftId:string)=>({draft:await new AuthoringDraftService(pool as any).get(actor,draftId)} as any);
    AuthoringDraftService.prototype.review=async(actor:any,draftId:string,revision:number)=>({
      ...await new AuthoringDraftService(pool as any).get(actor,draftId),revision,contentHash:'a'.repeat(64),status:'READY_FOR_APPROVAL'
    } as any);
    try{
      const generate=new GenerateRemediationWorkshopUseCase(pool as any);
      const generatedA=await generate.execute({tenantId:f.tenant,userId:f.teacher,role:'docente'} as any,planA!.id,{idempotencyKey:`ha06c_gen_a_${suffix}`,knowledgeMode:'AI_ONLY'});
      const generatedB=await generate.execute({tenantId:f.tenant,userId:f.teacher,role:'docente'} as any,planB!.id,{idempotencyKey:`ha06c_gen_b_${suffix}`,knowledgeMode:'AI_ONLY'});
      assert.equal(generatedA.usedApprovedBankOnly,true);
      assert.equal(generatedB.usedApprovedBankOnly,true);
      assert.equal(generatedA.draft.offeringId,f.offerA);
      assert.equal(generatedB.draft.offeringId,f.offerB);
      assert.equal(generatedA.draft.publication.targetSectionIds[0],f.sectionA);
      assert.equal(generatedB.draft.publication.targetSectionIds[0],f.sectionB);
      assert.equal(generatedA.draft.config.phases[0].items[0].provenance.bankWorkshopId,f.bankWorkshopA);
      assert.equal(generatedB.draft.config.phases[0].items[0].provenance.bankWorkshopId,f.bankWorkshopB,
        'la edición B no reutiliza el elemento del banco de la edición A');
      assert.equal(generatedA.status,'READY_FOR_APPROVAL');
      assert.equal(generatedB.status,'READY_FOR_APPROVAL');
    }finally{
      PedagogicalWelcomeService.prototype.generate=originalWelcome;
      AuthoringDraftService.prototype.review=originalReview;
    }
    const receiptsAfterGeneration=Number((await pool.query(`SELECT count(*)::int AS count FROM \"${platformSchemaName}\".student_interaction_receipts WHERE tenant_id=$1`,[f.tenant])).rows[0].count);
    assert.equal(receiptsAfterGeneration,receiptsBeforeGeneration,'generar/clonar borradores de refuerzo no atribuye interacciones ni licencias');

    const sourceState=await withTenant(pool,f.tenant,client=>client.query(`SELECT s.id,s.version,s.status,r.item_id,r.status AS item_status,r.points
      FROM learning_sessions s JOIN workshop_item_results r ON r.tenant_id=s.tenant_id AND r.session_id=s.id
      WHERE s.tenant_id=$1 AND s.id=ANY($2::varchar[]) ORDER BY s.id`,[f.tenant,[f.sourceSessionA,f.sourceSessionB]]));
    assert.equal(sourceState.rowCount,2);
    assert.ok(sourceState.rows.every((r:any)=>r.version===1&&r.status==='COMPLETED'&&r.item_status==='INCORRECT_EXHAUSTED'&&Number(r.points)===0),
      'generar refuerzo no altera las sesiones ni resultados académicos de origen');
  },{testUrl:TEST_URL});
});

test('HA06c-T02: la clave compartida conserva tutorías dentro de cada período y admite separación legacy',async()=>{
  const {sharedReinforcementProfileKey}=await import('../src/application/remediation/create-plan.ts');
  const scope={knowledgeMode:'HYBRID',knowledgeSourceIds:['source-a'],tutorRules:[],language:'es'};
  const a=sharedReinforcementProfileKey('subject',scope,true,'plan-a',1,'offer-a');
  const sameA=sharedReinforcementProfileKey('subject',scope,true,'plan-b',2,'offer-a');
  const b=sharedReinforcementProfileKey('subject',scope,true,'plan-a',1,'offer-b');
  const legacy=sharedReinforcementProfileKey('subject',scope,true,'plan-a',1,null);
  assert.equal(a,sameA,'misma materia/política/edición puede reutilizar la plantilla compartida');
  assert.notEqual(a,b,'la misma materia y política en otra edición recibe identidad independiente');
  assert.notEqual(a,legacy,'una plantilla legacy no se mezcla con una edición resuelta');
});
