import {settingsSchema} from '../evaluation/mastery.js';
import {studentMastery} from '../evaluation/mastery-evidence.js';
import {publicationDiagnosis} from '../evaluation/mastery-publication.js';
import {effectiveMastery} from '../evaluation/mastery-policy.js';
import {refreshDiagnosedRecovery} from '../evaluation/mastery-recovery.js';
import type pg from 'pg';
import crypto from 'node:crypto';
import { resolveWorkshopLanguage } from '@plataforma/contracts';
import { deriveRemediationDiagnosis, type DiagnosableWorkshopItem } from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { PgItemResultRepository } from '../../infrastructure/pg/item-result.repo.js';
import { PgRemediationRepository, type RemediationPlanRecord } from '../../infrastructure/pg/remediation.repo.js';

export interface CreateRemediationPlanOptions {
  targetAutonomyFactorBps?: number;
}

export function sharedReinforcementProfileKey(subjectId:string,scope:any,shareProfileByScope:boolean,planId:string,sourceRevision:number,offeringId?:string|null):string {
  const identity={subjectId,sources:[...new Set(scope.knowledgeSourceIds||[])].sort(),
    knowledgeMode:scope.knowledgeMode||'HYBRID',tutorRules:Array.isArray(scope.tutorRules)?scope.tutorRules:[],
    language:resolveWorkshopLanguage(scope.language),interactionPolicy:scope.interactionPolicy||'Una pregunta orientadora por turno centrada en la brecha.',
    hintsPolicy:scope.hintsPolicy||'Pistas graduales focalizadas exclusivamente en las brechas confirmadas.',
    ...(offeringId?{offeringId}:{}),
    ...(!shareProfileByScope?{planId,sourceRevision}:{})};
  return crypto.createHash('sha256').update(JSON.stringify(identity)).digest('hex');
}

async function ensureReinforcementTutorAssignment(client:pg.PoolClient,session:any,plan:RemediationPlanRecord){
  if(!plan.gaps.length||!['ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL'].includes(plan.status))return;
  if(session.scope_resolution==='UNRESOLVED')return;
  const scopeKey=session.offering_id?`OFFER:${session.offering_id}`:'NULL:LEGACY_TEMPLATE';
  const policyRow=(await client.query('SELECT config FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3',[session.tenant_id,session.subject_id,scopeKey])).rows[0];
  const policy=policyRow?.config||{};
  if(!policy.enabled||!policy.autoAssignConfirmedGaps)return;
  if(session.section_id&&(await effectiveMastery(client,session.tenant_id,session.period_id,session.subject_id,session.section_id)).revision)return;
  const now=Date.now();
  const prior=(await client.query(`SELECT id FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND source_revision=$3 AND status NOT IN ('REVOKED','SUPERSEDED') LIMIT 1`,[plan.tenantId,plan.id,plan.sourceRevision])).rows[0];
  if(prior)return;
  const activeCount=Number((await client.query(`SELECT count(*)::int AS n FROM subject_tutor_assignments WHERE tenant_id=$1 AND student_id=$2 AND subject_id=$3 AND offering_scope_key=$4 AND status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED')`,[plan.tenantId,plan.studentId,plan.subjectId,scopeKey])).rows[0].n);
  if(activeCount>=Math.max(1,Number(policy.maxActivePerStudent)||5))return;
  const scope=plan.policySnapshot?.tutorScope||{};
  const normalizedScope={subjectId:plan.subjectId,competencies:[...new Set(scope.allowedCompetencyIds||[])].sort(),objectives:[...new Set(scope.allowedObjectiveIds||[])].sort(),concepts:[...new Set(scope.allowedConceptIds||[])].sort(),sources:[...new Set(scope.knowledgeSourceIds||[])].sort(),knowledgeMode:scope.knowledgeMode||'HYBRID'};
  // Tutor identity describes the shared learning resource and policies. The
  // per-student objective/competency scope remains on the assignment/plan.
  // Thus a student with one extra gap does not force a duplicate tutor profile.
  const reinforcementKey=sharedReinforcementProfileKey(plan.subjectId,scope,policy.shareProfileByScope!==false,plan.id,plan.sourceRevision,session.offering_id||null);
  let profile=(await client.query(`SELECT id,status,current_version_number,offering_id,scope_resolution,offering_scope_key FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND reinforcement_key=$3 FOR UPDATE`,[plan.tenantId,plan.subjectId,reinforcementKey])).rows[0];
  if(profile&&['ARCHIVED','PAUSED'].includes(profile.status))return;
  const config={knowledgeMode:['STRICT_DOCS','HYBRID','AI_ONLY'].includes(scope.knowledgeMode)?scope.knowledgeMode:'HYBRID',knowledgeSourceIds:Array.isArray(scope.knowledgeSourceIds)?scope.knowledgeSourceIds:[],tutorRules:Array.isArray(scope.tutorRules)?scope.tutorRules:[],hintGenerationMode:'HYBRID',language:resolveWorkshopLanguage(scope.language),objective:'Tutor compartido de refuerzo adaptativo. El alcance curricular, el diagnóstico y la evidencia se determinan de forma privada por asignación.',concepts:'Objetivos y conceptos de refuerzo indicados por la asignación individual; no inferir ni exponer los de otros estudiantes.',prerequisites:'',explainWhen:'Cuando el estudiante necesite avanzar en un objetivo de aprendizaje confirmado.',feedbackPolicy:'Reconoce avances parciales y orienta un paso concreto, sin convertir las ayudas recibidas en una falta de aprendizaje.',adaptationPolicy:'Ajusta el apoyo a las brechas confirmadas de la asignación individual.',interactionPolicy:scope.interactionPolicy||'Una pregunta orientadora por turno centrada en la brecha confirmada.',outOfScope:'No evalúes ni reveles información de otros estudiantes o de diagnósticos fuera de la asignación.',hintsPolicy:scope.hintsPolicy||'Pistas graduales focalizadas en los conceptos confirmados, sin revelar la solución.'};
  if(!profile){
    const id=`stp_auto_${reinforcementKey.slice(0,32)}`,status=policy.requireTeacherReview===false?'ACTIVE':'DRAFT';
    await client.query(`INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_by,created_at,updated_at,profile_type,origin,audience_scope,reinforcement_key,offering_id,scope_resolution)
      VALUES($1,$2,$3,$4,$5,FALSE,1,$6,$7,$7,'REINFORCEMENT','AUTOMATIC','SELECTED_STUDENTS',$8,$9,$10) ON CONFLICT(tenant_id,subject_id,reinforcement_key) WHERE reinforcement_key IS NOT NULL DO NOTHING`,
      [id,plan.tenantId,plan.subjectId,`Refuerzo · ${normalizedScope.objectives.length||normalizedScope.competencies.length||'personalizado'}`,status,session.teacher_id||null,now,reinforcementKey,session.offering_id||null,session.scope_resolution]);
    profile=(await client.query(`SELECT id,status,current_version_number,offering_id,scope_resolution,offering_scope_key FROM subject_tutor_profiles WHERE tenant_id=$1 AND subject_id=$2 AND reinforcement_key=$3 FOR UPDATE`,[plan.tenantId,plan.subjectId,reinforcementKey])).rows[0];
    if(profile?.id===id)await client.query(`INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_by,created_at) VALUES($1,$2,$3,1,$4::jsonb,$5,$6)`,[plan.tenantId,plan.subjectId,id,JSON.stringify(config),session.teacher_id||null,now]);
  }
  if(!profile||profile.status==='ARCHIVED')return;
  if(profile.offering_id!==session.offering_id||profile.scope_resolution!==session.scope_resolution)return;
  const assignmentId=`sta_auto_${crypto.createHash('sha256').update(`${plan.tenantId}:${plan.id}:${plan.sourceRevision}`).digest('hex').slice(0,32)}`;
  const status=profile.status==='ACTIVE'?'ASSIGNED':'PENDING_REVIEW';
  await client.query(`INSERT INTO subject_tutor_assignments(tenant_id,id,subject_id,profile_id,student_id,section_id,source_plan_id,source_revision,status,scope_snapshot,assigned_by,assigned_at,updated_at,offering_id,scope_resolution,profile_scope_key)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,NULL,$11,$11,$12,$13,$14) ON CONFLICT DO NOTHING`,
    [plan.tenantId,assignmentId,plan.subjectId,profile.id,plan.studentId,session.section_id,plan.id,plan.sourceRevision,status,JSON.stringify({profileType:'REINFORCEMENT',source:'CONFIRMED_WORKSHOP_GAPS',sourcePlanId:plan.id,sourceRevision:plan.sourceRevision,gapIds:plan.gaps.map(g=>g.sourceItemId),objectiveIds:normalizedScope.objectives,competencyIds:normalizedScope.competencies,conceptIds:normalizedScope.concepts}),now,session.offering_id||null,session.scope_resolution,profile.offering_scope_key]);
  const savedAssignment=(await client.query(`SELECT id FROM subject_tutor_assignments WHERE tenant_id=$1 AND source_plan_id=$2 AND source_revision=$3 AND status NOT IN ('REVOKED','SUPERSEDED') LIMIT 1`,[plan.tenantId,plan.id,plan.sourceRevision])).rows[0];
  if(savedAssignment){
    for(const gap of plan.gaps){
      const objectiveId=gap.learningObjectiveIds?.[0]||gap.competencyIds?.[0];
      if(!objectiveId)continue;
      const signature=crypto.createHash('sha256').update(JSON.stringify({objectiveId,conceptIds:[...new Set(gap.conceptIds||[])].sort(),criterionIds:[...new Set(gap.criterionIds||[])].sort(),gapType:gap.gapType||'NOT_DEMONSTRATED'})).digest('hex');
      const cohortId=`rtc_${crypto.createHash('sha256').update(`${plan.tenantId}:${plan.subjectId}:${session.section_id||'subject'}:${signature}`).digest('hex').slice(0,32)}`;
      const curriculumIds=[...new Set([...(gap.learningObjectiveIds||[]),...(gap.competencyIds||[])])];
      const enrollmentCount=Number((await client.query(`SELECT count(DISTINCT s.student_id)::int AS n
        FROM learning_sessions s
        JOIN final_evaluations fe ON fe.tenant_id=s.tenant_id AND fe.session_id=s.id AND fe.status='PUBLISHED'
        JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id AND wa.section_id=$2
        JOIN workshops w ON w.tenant_id=wa.tenant_id AND w.id=wa.workshop_id AND w.offering_scope_key=$4
        JOIN workshop_item_results wr ON wr.tenant_id=s.tenant_id AND wr.session_id=s.id
          AND wr.status IN ('CORRECT','INCORRECT_EXHAUSTED','CLOSED_ASSESSED','REVIEW_REQUIRED')
        JOIN workshop_version_items wi ON wi.tenant_id=wr.tenant_id AND wi.workshop_id=wr.workshop_id
          AND wi.version_number=wr.version_number AND wi.item_id=wr.item_id
        WHERE s.tenant_id=$1 AND (wi.config->'curriculum'->'learningObjectiveIds' ?| $3::text[]
          OR wi.config->'curriculum'->'competencyIds' ?| $3::text[])`,[plan.tenantId,session.section_id,curriculumIds,scopeKey])).rows[0]?.n||0);
      const pol=(await client.query('SELECT config,revision FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3',[plan.tenantId,plan.subjectId,scopeKey])).rows[0];
      const policy=typeof pol?.config==='string'?JSON.parse(pol.config):pol?.config||{};
      const sigData={objectiveId,conceptIds:[...new Set(gap.conceptIds||[])].sort(),criterionIds:[...new Set(gap.criterionIds||[])].sort(),gapType:gap.gapType||'NOT_DEMONSTRATED'};
      await client.query("INSERT INTO subject_tutor_reinforcement_cohorts(tenant_id,id,subject_id,section_id,period_id,gap_signature,profile_id,policy_revision,denominator_count,status,config_snapshot,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'OBSERVING',$10::jsonb,$11,$11) ON CONFLICT(tenant_id,id) DO UPDATE SET denominator_count=EXCLUDED.denominator_count,profile_id=COALESCE(subject_tutor_reinforcement_cohorts.profile_id,EXCLUDED.profile_id),updated_at=EXCLUDED.updated_at",[plan.tenantId,cohortId,plan.subjectId,session.section_id,session.period_id||null,signature,profile.id,Number(pol?.revision||0),enrollmentCount,JSON.stringify(sigData),now]);
      await client.query('INSERT INTO subject_tutor_assignment_gap_links(tenant_id,assignment_id,source_plan_id,source_revision,source_item_id,objective_id,cohort_id,evidence_id,active,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,TRUE,$9) ON CONFLICT(tenant_id,assignment_id,source_plan_id,source_revision,source_item_id,objective_id) DO UPDATE SET active=TRUE,cohort_id=EXCLUDED.cohort_id',[plan.tenantId,savedAssignment.id,plan.id,plan.sourceRevision,gap.sourceItemId,objectiveId,cohortId,gap.evidenceId||null,now]);
      const learners=Number((await client.query(`SELECT count(DISTINCT a.student_id)::int AS n
        FROM subject_tutor_assignment_gap_links g
        JOIN subject_tutor_assignments a ON a.tenant_id=g.tenant_id AND a.id=g.assignment_id
        JOIN remediation_plans rp ON rp.tenant_id=g.tenant_id AND rp.id=g.source_plan_id AND rp.student_id=a.student_id
        JOIN learning_sessions s ON s.tenant_id=rp.tenant_id AND s.id=rp.source_session_id AND s.student_id=rp.student_id
        JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id AND wa.section_id=$3
        JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id AND cs.offering_id IS NOT DISTINCT FROM $4
        JOIN final_evaluations fe ON fe.tenant_id=rp.tenant_id AND fe.session_id=rp.source_session_id AND fe.status='PUBLISHED'
        WHERE g.tenant_id=$1 AND g.cohort_id=$2 AND g.active=TRUE
        AND a.section_id=$3 AND a.offering_scope_key=$5
        AND a.status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED')
          AND rp.status IN ('ACTIVE','WAITING_REVIEW','AWAITING_APPROVAL')`,[plan.tenantId,cohortId,session.section_id,session.offering_id||null,scopeKey])).rows[0].n);
      const prevalence=enrollmentCount?Math.round(learners*10000/enrollmentCount):0;
      const cohortActive=learners>=Math.max(2,Number(policy.cohortMinLearners)||2)&&prevalence>=Math.max(500,Number(policy.cohortMinPrevalenceBps)||2000);
      await client.query('UPDATE subject_tutor_reinforcement_cohorts SET learner_count=$3,status=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2',[plan.tenantId,cohortId,learners,cohortActive?'ACTIVE':'OBSERVING',now]);
      await client.query("INSERT INTO subject_tutor_learning_states(tenant_id,assignment_id,objective_id,stage,policy_revision,state_snapshot,updated_at) VALUES($1,$2,$3,'DIAGNOSE',$4,$5::jsonb,$6) ON CONFLICT(tenant_id,assignment_id,objective_id) DO NOTHING",[plan.tenantId,savedAssignment.id,objectiveId,Number(pol?.revision||0),JSON.stringify({sourcePlanId:plan.id,sourceRevision:plan.sourceRevision,gapSignature:signature}),now]);
      await client.query('UPDATE subject_tutor_assignments SET cohort_id=$3,updated_at=$4 WHERE tenant_id=$1 AND id=$2 AND cohort_id IS NULL',[plan.tenantId,savedAssignment.id,cohortId,now]);
    }
    for(const item of plan.achievedItems||[]){
      if(!item.evidenceId||!['ACHIEVED_INDEPENDENT','ACHIEVED_ASSISTED'].includes(item.diagnosis))continue;
      const objectiveIds=(item.learningObjectiveIds||[]).length?item.learningObjectiveIds:item.competencyIds||[];
      for(const objectiveId of objectiveIds){
        const eventId=`stpe_${crypto.createHash('sha256').update(`${savedAssignment.id}:${objectiveId}:${item.evidenceId}:${plan.sourceRevision}`).digest('hex').slice(0,32)}`;
        await client.query(`INSERT INTO subject_tutor_progress_events(tenant_id,id,assignment_id,objective_id,evidence_id,source_revision,achievement_bps,independence,event_source,observed_at,metadata)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,'WORKSHOP_RESULT',$9,$10::jsonb) ON CONFLICT(tenant_id,assignment_id,objective_id,evidence_id,source_revision) DO NOTHING`,
          [plan.tenantId,eventId,savedAssignment.id,objectiveId,item.evidenceId,plan.sourceRevision,Math.max(0,Math.min(10000,Number(item.achievementBps??10000))),item.diagnosis==='ACHIEVED_ASSISTED'?'ASSISTED':'INDEPENDENT',now,JSON.stringify({sourceSessionId:plan.sourceSessionId,sourceItemId:item.sourceItemId})]);
      }
    }
  }
}

export async function ensureRemediationPlanInTransaction(
  client: pg.PoolClient,
  tenantId: string,
  sessionId: string,
  options: CreateRemediationPlanOptions & {publication?:boolean;historical?:boolean} = {}
): Promise<RemediationPlanRecord | null> {
  const sesRes = await client.query(
    `SELECT s.*, a.workshop_id, a.section_id, a.recovery_rule, a.is_graded,
       ap.lifecycle_status, cs.teacher_id, cs.offering_id,cs.scope_resolution,cs.period_id,w.subject_id, w.title AS workshop_title
     FROM learning_sessions s
     JOIN workshop_assignments a ON a.tenant_id = s.tenant_id AND a.id = s.assignment_id
     JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
     LEFT JOIN academic_periods ap ON ap.tenant_id=cs.tenant_id AND ap.id=cs.period_id
     JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
     WHERE s.tenant_id = $1 AND s.id = $2`,
    [tenantId, sessionId]
  );
  const session = sesRes.rows[0];
  if (!session) return null;

  const verRes = await client.query(
    `SELECT config FROM workshop_versions
     WHERE tenant_id = $1 AND workshop_id = $2 AND version_number = $3`,
    [tenantId, session.workshop_id, session.workshop_version_number]
  );
  const versionConfig = verRes.rows[0]?.config || {};
  const itemRows = await PgItemResultRepository.list(client, tenantId, sessionId);

  const policySnap =
    typeof session.policy_snapshot === 'string'
      ? JSON.parse(session.policy_snapshot)
      : session.policy_snapshot || {};
  const helpFactorsBps = policySnap?.policy?.helpFactorsBps || [10000, 8000, 6000, 4000];
  const rule=session.recovery_rule;
  const matrix=session.is_graded&&(rule?.settings?.recoveryMode??'legacy')!=='legacy';
  if(matrix&&options.publication){
    // Concurrent workshops for the same learner must see each other's committed evidence.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
      [JSON.stringify(['mastery',tenantId,session.section_id,session.student_id])]);
    const prior=(await client.query(`SELECT p.* FROM remediation_plans p WHERE p.tenant_id=$1
      AND p.source_session_id=$2 AND p.source_revision=$3 AND (p.policy_snapshot ? 'masteryDiagnosis'
        OR EXISTS(SELECT 1 FROM mastery_recovery_events ev WHERE ev.tenant_id=p.tenant_id
          AND ev.session_id=p.source_session_id AND ev.source_version=p.source_revision))`,
      [tenantId,session.id,session.version])).rows[0];
    if(prior)return PgRemediationRepository.fromRow(prior);
  }
  // Per-question credit factors are only for legacy plans. A percentage of
  // independent successes cannot be compared with an individual help penalty.
  const targetAutonomyFactorBps = matrix&&!options.historical ? 0 :
    options.targetAutonomyFactorBps ??
    versionConfig.targetAutonomyFactorBps ??
    policySnap?.policy?.targetAutonomyFactorBps ??
    0;

  const diagnosableItems: DiagnosableWorkshopItem[] = itemRows.map((row) => ({
    itemId: row.item_id,
    status: row.status,
    highestDeliveredLevel: Number(row.highest_delivered_level) as 0 | 1 | 2 | 3,
    cycleIndex: Number(row.cycle_index) as 0 | 1 | 2 | 3,
    evidenceId: row.evidence_id || null,
    maxPoints: Number(row.max_points),
    points: row.points === null ? null : Number(row.points),
    componentScoring:(()=>{
      const scored=row.verification?.componentScoring?.components||[];
      const definitions=row.config?.assessmentSpec?.version===4?row.config.assessmentSpec.componentScoring.components:[];
      return scored.length?{components:scored.map((component:any)=>{
        const definition=definitions.find((entry:any)=>entry.id===component.componentId);
        return {...component,...(definition?{criterionId:definition.criterionId,requirementIds:definition.requirementIds,competencyIds:definition.competencyIds||[],
          learningObjectiveIds:definition.learningObjectiveIds||[],conceptIds:definition.conceptIds||[],curriculumCriterionIds:definition.curriculumCriterionIds||[]}:{})};
      })}:null;
    })(),
    curriculum: row.config?.curriculum || {
      competencyIds: versionConfig.compIds || [],
      learningObjectiveIds: [],
      conceptIds: [],
      criterionIds: []
    }
  }));

  const diagnosis = deriveRemediationDiagnosis({
    items: diagnosableItems,
    helpFactorsBps,
    helpPenaltyBasis: policySnap?.policy?.helpPenaltyBasis,
    targetAutonomyFactorBps
  });

  let masteryDiagnosis:ReturnType<typeof publicationDiagnosis>|undefined;
  if(matrix&&options.publication&&session.status==='COMPLETED'&&session.lifecycle_status==='ACTIVE'&&
     rule.subject===session.subject_id&&rule.period===session.period_id){
    const settings=settingsSchema.parse(rule.settings);
    const rows=await studentMastery(client,tenantId,session.section_id,session.student_id,settings,
      {assignment:session.assignment_id,session:session.id});
    masteryDiagnosis=publicationDiagnosis(diagnosis,rows,diagnosableItems,session.assignment_id,settings,Number(rule.revision));
  }

  // Derivar alcance acotado del tutor individual directamente desde el snapshot inmutable (0 llamadas LLM extra)
  const allowedCompetencyIds = [
    ...new Set(diagnosis.confirmedGaps.flatMap((g) => g.competencyIds || []))
  ];
  const allowedObjectiveIds = [
    ...new Set(diagnosis.confirmedGaps.flatMap((g) => g.learningObjectiveIds || []))
  ];
  const allowedConceptIds = [
    ...new Set(diagnosis.confirmedGaps.flatMap((g) => g.conceptIds || []))
  ];
  const allowedSourceIds = Array.isArray(versionConfig.knowledgeSourceIds)
    ? [...versionConfig.knowledgeSourceIds]
    : [];

  const tutorScope = {
    workshopId: session.workshop_id,
    workshopVersionNumber: Number(session.workshop_version_number),
    workshopTitle: session.workshop_title,
    offeringId: session.offering_id || null,
    scopeResolution: session.scope_resolution,
    periodId: session.period_id || null,
    knowledgeMode: versionConfig.knowledgeMode || 'HYBRID',
    knowledgeSourceIds: allowedSourceIds,
    tutorRules: Array.isArray(versionConfig.tutorRules) ? versionConfig.tutorRules : [],
    interactionPolicy:
      versionConfig.interactionPolicy || 'Una pregunta orientadora por turno centrada en la brecha.',
    hintsPolicy:
      versionConfig.hintsPolicy || 'Pistas graduales focalizadas exclusivamente en el concepto por reforzar.',
    language: resolveWorkshopLanguage(versionConfig.language ?? versionConfig.lang),
    allowedCompetencyIds,
    allowedObjectiveIds,
    allowedConceptIds,
    allowedSourceItemIds: diagnosis.confirmedGaps.map((g) => g.sourceItemId)
  };

  const plan=await PgRemediationRepository.upsertInTransaction(client, {
    tenantId,
    studentId: session.student_id,
    subjectId: session.subject_id,
    sourceSessionId: session.id,
    sourceRevision: Number(session.version),
    status: diagnosis.planStatus,
    confirmedGaps: diagnosis.confirmedGaps,
    pendingItems: diagnosis.pendingItems,
    achievedItems: diagnosis.achievedItems,
    policySnapshot: {
      ...policySnap,
      targetAutonomyFactorBps,
      ...(masteryDiagnosis?{masteryDiagnosis}:{}),
      tutorScope
    }
  });
  await client.query(`UPDATE subject_tutor_assignments SET status='SUPERSEDED',updated_at=$4 WHERE tenant_id=$1 AND source_plan_id IN (SELECT id FROM remediation_plans WHERE tenant_id=$1 AND source_session_id=$2 AND source_revision<$3) AND status NOT IN ('REVOKED','SUPERSEDED')`,[tenantId,session.id,Number(session.version),Date.now()]);
  await client.query(`UPDATE subject_tutor_assignment_gap_links g SET active=FALSE
    FROM subject_tutor_assignments a WHERE g.tenant_id=$1 AND a.tenant_id=g.tenant_id AND a.id=g.assignment_id
      AND a.status IN ('REVOKED','SUPERSEDED') AND g.active=TRUE
      AND g.source_plan_id IN (SELECT id FROM remediation_plans WHERE tenant_id=$1 AND source_session_id=$2 AND source_revision<$3)`,
    [tenantId,session.id,Number(session.version)]);
  await ensureReinforcementTutorAssignment(client,session,plan);
  return plan;
}

export class CreateRemediationPlanUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(
    tenantId: string,
    sessionId: string,
    options: CreateRemediationPlanOptions = {},
    actor?: {userId:string;role:string}
  ): Promise<RemediationPlanRecord | null> {
    return withTenant(this.pool, tenantId, async client=>{
      // Serialize with publication and classroom verification before changing the plan.
      const source=(await client.query(`SELECT p.*,p.policy_snapshot->>'targetAutonomyFactorBps' AS threshold,
        EXISTS(SELECT 1 FROM mastery_recovery_events ev WHERE ev.tenant_id=s.tenant_id
          AND ev.session_id=s.id AND ev.source_version=s.version) AS recorded,
        p.policy_snapshot->'remediationWorkshop'->>'publishedAssignmentId' AS assigned
        FROM learning_sessions s JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        LEFT JOIN remediation_plans p ON p.tenant_id=s.tenant_id AND p.source_session_id=s.id AND p.source_revision=s.version
        WHERE s.tenant_id=$1 AND s.id=$2 AND a.recovery_rule->'settings'->>'recoveryMode'<>'legacy'
        FOR UPDATE OF s`,[tenantId,sessionId])).rows[0];
      let historical=false;
      if(source){
        if(!actor||!['docente','admin'].includes(actor.role))
          throw Object.assign(new Error('Solo el equipo docente puede actualizar el diagnóstico evaluable.'),{status:403});
        // Re-reading a publication must not rebuild its plan from later evidence.
        // Historical events without a matrix snapshot retain their original workflow.
        if(source.policy_snapshot?.masteryDiagnosis||!source.recorded){
          if(options.targetAutonomyFactorBps!=null)
            throw Object.assign(new Error('La autonomía se determina con la matriz del taller.'),{status:409});
          if(source.id)return PgRemediationRepository.fromRow(source);
        }
        const threshold=options.targetAutonomyFactorBps??(source.threshold==null?undefined:Number(source.threshold));
        if(threshold!=null&&(!Number.isInteger(threshold)||threshold<0||threshold>10000))
          throw Object.assign(new Error('Umbral de autonomía inválido.'),{status:400});
        if(source.assigned&&threshold!==Number(source.threshold))
          throw Object.assign(new Error('El refuerzo asignado conserva su criterio de autonomía.'),{status:409});
        historical=source.recorded;
        options={...options,targetAutonomyFactorBps:threshold};
      }
      const plan=await ensureRemediationPlanInTransaction(client,tenantId,sessionId,{...options,historical});
      if(source&&plan&&actor)await refreshDiagnosedRecovery(client,tenantId,sessionId,actor.userId);
      return plan;
    });
  }
}
