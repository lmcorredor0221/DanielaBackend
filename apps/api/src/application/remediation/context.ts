import type pg from 'pg';
import { resolveWorkshopLanguage, type WorkshopLanguage } from '@plataforma/contracts';
import crypto from 'node:crypto';
import { recordStudentInteractionAccepted } from '../licensing/record-student-interaction.js';
import { createTutorRuntime, type TutorRuntime, TutorRuntimeError } from '../tutor-runtime.js';
import { withTenant } from '../../db/tenant-context.js';
import {
  PgRemediationRepository,
  type RemediationPlanRecord
} from '../../infrastructure/pg/remediation.repo.js';

export interface BoundedRemediationTutorConfig {
  planId: string;
  studentId: string;
  subjectId: string;
  sourceSessionId: string;
  sourceRevision: number;
  knowledgeMode: 'STRICT_DOCS' | 'HYBRID' | 'AI_ONLY';
  knowledgeSourceIds: string[];
  tutorRules: Array<{ kind: string; rule: string }>;
  interactionPolicy: string;
  hintsPolicy: string;
  language: WorkshopLanguage;
  allowedCompetencyIds: string[];
  allowedObjectiveIds: string[];
  allowedConceptIds: string[];
  allowedSourceItemIds: string[];
  outOfScope: string;
}

export interface RemediationTurnInput {
  studentMessage: string;
  competencyId?: string;
  learningObjectiveId?: string;
  conceptId?: string;
  sourceId?: string;
  sourceItemId?: string;
}

export interface RemediationAcademicScope {
  offeringId: string | null;
  scopeResolution: 'RESOLVED' | 'LEGACY_TEMPLATE';
  sectionId: string;
  periodId: string | null;
  policyScopeKey: string;
}

export function remediationPolicyScopeKey(offeringId: string | null, scopeResolution: string): string {
  if (scopeResolution === 'RESOLVED' && offeringId) return `OFFER:${offeringId}`;
  if (scopeResolution === 'LEGACY_TEMPLATE' && !offeringId) return 'NULL:LEGACY_TEMPLATE';
  throw new TutorRuntimeError(
    'REMEDIATION_SCOPE_UNRESOLVED',
    'El período de la sesión origen no está resuelto. No se iniciará refuerzo en un alcance ambiguo.',
    409
  );
}

/**
 * Deriva determinísticamente la configuración del tutor individual de refuerzo
 * a partir del snapshot del plan, con cero llamadas diagnósticas extra al LLM.
 */
export function deriveRemediationTutorConfig(
  plan: RemediationPlanRecord
): BoundedRemediationTutorConfig {
  const scope = plan.policySnapshot?.tutorScope || {};
  const allowedCompetencyIds = Array.isArray(scope.allowedCompetencyIds)
    ? scope.allowedCompetencyIds
    : [...new Set(plan.gaps.flatMap((g) => g.competencyIds || []))];
  const allowedObjectiveIds = Array.isArray(scope.allowedObjectiveIds)
    ? scope.allowedObjectiveIds
    : [...new Set(plan.gaps.flatMap((g) => g.learningObjectiveIds || []))];
  const allowedConceptIds = Array.isArray(scope.allowedConceptIds)
    ? scope.allowedConceptIds
    : [...new Set(plan.gaps.flatMap((g) => g.conceptIds || []))];
  const allowedSourceItemIds = Array.isArray(scope.allowedSourceItemIds)
    ? scope.allowedSourceItemIds
    : plan.gaps.map((g) => g.sourceItemId);
  const knowledgeSourceIds = Array.isArray(scope.knowledgeSourceIds)
    ? scope.knowledgeSourceIds
    : [];

  return {
    planId: plan.id,
    studentId: plan.studentId,
    subjectId: plan.subjectId,
    sourceSessionId: plan.sourceSessionId,
    sourceRevision: plan.sourceRevision,
    knowledgeMode: scope.knowledgeMode || 'HYBRID',
    knowledgeSourceIds,
    tutorRules: Array.isArray(scope.tutorRules) ? scope.tutorRules : [],
    interactionPolicy:
      scope.interactionPolicy || 'Una pregunta orientadora por turno centrada en la brecha.',
    hintsPolicy:
      scope.hintsPolicy || 'Pistas graduales focalizadas exclusivamente en el concepto por reforzar.',
    language: resolveWorkshopLanguage(scope.language),
    allowedCompetencyIds,
    allowedObjectiveIds,
    allowedConceptIds,
    allowedSourceItemIds,
    outOfScope:
      'Cualquier competencia, objetivo, concepto o documento que no pertenezca a las brechas confirmadas del plan.'
  };
}

export function validateRemediationTurnScope(
  plan: RemediationPlanRecord,
  tutorConfig: BoundedRemediationTutorConfig,
  input: RemediationTurnInput
): void {
  if (!['ACTIVE', 'WAITING_REVIEW', 'AWAITING_APPROVAL'].includes(plan.status) || !plan.gaps.length) {
    throw new TutorRuntimeError(
      'REMEDIATION_PLAN_NOT_ACTIVE',
      'El diagnóstico no contiene una brecha confirmada vigente para trabajar.',
      409
    );
  }
  if (!input.studentMessage || !input.studentMessage.trim()) {
    throw new TutorRuntimeError(
      'EMPTY_REMEDIATION_MESSAGE',
      'Escribe una consulta o respuesta para el tutor de refuerzo.',
      400
    );
  }
  if (
    input.competencyId &&
    !tutorConfig.allowedCompetencyIds.includes(input.competencyId)
  ) {
    throw new TutorRuntimeError(
      'REMEDIATION_SCOPE_VIOLATION',
      'La competencia solicitada no pertenece a las brechas confirmadas del plan.',
      422
    );
  }
  if (
    input.learningObjectiveId &&
    !tutorConfig.allowedObjectiveIds.includes(input.learningObjectiveId)
  ) {
    throw new TutorRuntimeError(
      'REMEDIATION_SCOPE_VIOLATION',
      'El objetivo de aprendizaje solicitado no pertenece a las brechas confirmadas del plan.',
      422
    );
  }
  if (
    input.conceptId &&
    !tutorConfig.allowedConceptIds.includes(input.conceptId)
  ) {
    throw new TutorRuntimeError(
      'REMEDIATION_SCOPE_VIOLATION',
      'El concepto solicitado no pertenece a las brechas confirmadas del plan.',
      422
    );
  }
  if (
    input.sourceId &&
    !tutorConfig.knowledgeSourceIds.includes(input.sourceId)
  ) {
    throw new TutorRuntimeError(
      'REMEDIATION_SCOPE_VIOLATION',
      'La fuente documental solicitada no está autorizada en el alcance del plan.',
      422
    );
  }
  if (
    input.sourceItemId &&
    !tutorConfig.allowedSourceItemIds.includes(input.sourceItemId)
  ) {
    throw new TutorRuntimeError(
      'REMEDIATION_SCOPE_VIOLATION',
      'El ítem de origen solicitado no pertenece a las brechas confirmadas del plan.',
      422
    );
  }
}

export class RemediationTutorService {
  private readonly repo: PgRemediationRepository;
  private readonly runtime: TutorRuntime;

  constructor(private readonly pool: pg.Pool, runtime?: TutorRuntime) {
    this.repo = new PgRemediationRepository(pool);
    this.runtime = runtime || createTutorRuntime(pool);
  }

  private async resolveAcademicScope(actor: { tenantId: string }, plan: RemediationPlanRecord): Promise<RemediationAcademicScope> {
    return withTenant(this.pool, actor.tenantId, async client => {
      const row = (await client.query(`SELECT cs.id AS section_id,cs.subject_id,cs.period_id,cs.offering_id,cs.scope_resolution,
          a.section_id AS assignment_section_id,w.subject_id AS workshop_subject_id,w.offering_id AS workshop_offering_id,
          w.scope_resolution AS workshop_scope_resolution
        FROM learning_sessions s
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        JOIN class_sections cs ON cs.tenant_id=a.tenant_id AND cs.id=a.section_id
        JOIN workshops w ON w.tenant_id=a.tenant_id AND w.id=a.workshop_id
        WHERE s.tenant_id=$1 AND s.id=$2 AND s.student_id=$3`,
        [actor.tenantId, plan.sourceSessionId, plan.studentId])).rows[0];
      if (!row || row.subject_id !== plan.subjectId || row.workshop_subject_id !== plan.subjectId || row.assignment_section_id !== row.section_id) {
        throw new TutorRuntimeError('NOT_FOUND', 'No se encontró la sesión académica de origen del plan.', 404);
      }
      const policyScopeKey = remediationPolicyScopeKey(row.offering_id || null, row.scope_resolution);
      if (row.workshop_offering_id !== (row.offering_id || null) || row.workshop_scope_resolution !== row.scope_resolution) {
        throw new TutorRuntimeError('REMEDIATION_SCOPE_MISMATCH', 'El taller origen no corresponde al período académico del plan.', 409);
      }
      const snapshotScope = plan.policySnapshot?.tutorScope || {};
      if ((snapshotScope.offeringId !== undefined && snapshotScope.offeringId !== (row.offering_id || null)) ||
          (snapshotScope.scopeResolution !== undefined && snapshotScope.scopeResolution !== row.scope_resolution)) {
        throw new TutorRuntimeError('REMEDIATION_SCOPE_MISMATCH', 'El contexto académico del plan cambió desde su diagnóstico.', 409);
      }
      return {
        offeringId: row.offering_id || null,
        scopeResolution: row.scope_resolution,
        sectionId: row.section_id,
        periodId: row.period_id || null,
        policyScopeKey
      };
    });
  }

  async turnStatus(actor:{tenantId:string;userId:string;role:string},planId:string,requestId:string){
    return withTenant(this.pool,actor.tenantId,async c=>{
      const plan=(await c.query('SELECT id FROM remediation_plans WHERE tenant_id=$1 AND id=$2 AND student_id=$3',[actor.tenantId,planId,actor.userId])).rows[0];
      if(!plan)throw new TutorRuntimeError('NOT_FOUND','Plan de refuerzo no encontrado.',404);
      const row=(await c.query(`SELECT status,response_json,updated_at FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND workflow_type='REMEDIATION_TUTOR' AND scope_id=$4`,[actor.tenantId,actor.userId,requestId,planId])).rows[0];
      if(!row)throw new TutorRuntimeError('TURN_NOT_FOUND','No se encontró esa solicitud de refuerzo.',404);
      const stale=row.status==='PENDING'&&Date.now()-Number(row.updated_at)>120000;
      if(stale)await c.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[actor.tenantId,actor.userId,requestId,Date.now()]);
      const status=stale?'UNKNOWN':row.status;
      return {requestId,planId,status,result:status==='COMPLETED'?row.response_json:null,retrySafe:status==='UNKNOWN'?false:undefined};
    });
  }

  async executeTurn(
    actor: { tenantId: string; userId: string; role: string; isSuperAdmin?: boolean },
    planId: string,
    input: RemediationTurnInput,
    requestId=`rem_${crypto.randomUUID()}`
  ) {
    const plan = await this.repo.findById(actor.tenantId, planId);
    if (!plan || (actor.role==='estudiante'&&plan.studentId!==actor.userId&&!actor.isSuperAdmin))throw new TutorRuntimeError('NOT_FOUND','Plan de refuerzo no encontrado.',404);
    const academicScope = await this.resolveAcademicScope(actor, plan);
    const tutorConfig=deriveRemediationTutorConfig(plan);
    validateRemediationTurnScope(plan,tutorConfig,input);
    const payloadHash=crypto.createHash('sha256').update(JSON.stringify({planId,sourceRevision:plan.sourceRevision,input:{...input,studentMessage:input.studentMessage.trim()}})).digest('hex');
    const operation=await withTenant(this.pool,actor.tenantId,async c=>{
      await c.query('SELECT pg_advisory_xact_lock(hashtext($1),hashtext($2))',[actor.tenantId,`remediation:${actor.userId}:${planId}`]);
      const planRow=(await c.query(`SELECT rp.subject_id,rp.source_revision FROM remediation_plans rp
        JOIN learning_sessions s ON s.tenant_id=rp.tenant_id AND s.id=rp.source_session_id AND s.student_id=rp.student_id
        JOIN workshop_assignments wa ON wa.tenant_id=s.tenant_id AND wa.id=s.assignment_id
        JOIN class_sections cs ON cs.tenant_id=wa.tenant_id AND cs.id=wa.section_id
        WHERE rp.tenant_id=$1 AND rp.id=$2 AND rp.student_id=$3 AND cs.id=$4
          AND cs.offering_id IS NOT DISTINCT FROM $5 AND cs.scope_resolution=$6`,
        [actor.tenantId,planId,actor.userId,academicScope.sectionId,academicScope.offeringId,academicScope.scopeResolution])).rows[0];
      if(!planRow||Number(planRow.source_revision)!==plan.sourceRevision)throw new TutorRuntimeError('REMEDIATION_PLAN_STALE','El diagnóstico cambió. Recarga el refuerzo antes de continuar.',409);
      const linked=(await c.query(`SELECT a.id,a.status AS assignment_status,p.status AS profile_status
        FROM subject_tutor_assignments a JOIN subject_tutor_profiles p ON p.tenant_id=a.tenant_id AND p.subject_id=a.subject_id AND p.id=a.profile_id
        WHERE a.tenant_id=$1 AND a.student_id=$2 AND a.source_plan_id=$3 AND a.source_revision=$4
          AND a.section_id=$5 AND a.offering_scope_key=$6 AND a.profile_scope_key=p.offering_scope_key
          AND a.status NOT IN ('REVOKED','SUPERSEDED') ORDER BY a.assigned_at DESC LIMIT 1`,
        [actor.tenantId,actor.userId,plan.id,plan.sourceRevision,academicScope.sectionId,academicScope.policyScopeKey])).rows[0];
      if(linked&&(!['ASSIGNED','IN_PROGRESS'].includes(linked.assignment_status)||!['ACTIVE'].includes(linked.profile_status)))
        throw new TutorRuntimeError('TUTOR_ASSIGNMENT_INACTIVE','La asignación o el tutor de refuerzo está pausado o requiere aprobación.',403);
      const now=Date.now();
      const inserted=await c.query(`INSERT INTO subject_tutor_turn_operations(tenant_id,user_id,request_id,subject_id,conversation_id,student_message,message_sha256,status,created_at,updated_at,workflow_type,scope_id)
        VALUES($1,$2,$3,$4,NULL,$5,$6,'PENDING',$7,$7,'REMEDIATION_TUTOR',$8) ON CONFLICT(tenant_id,user_id,request_id) DO NOTHING RETURNING request_id`,
        [actor.tenantId,actor.userId,requestId,planRow.subject_id,input.studentMessage.trim(),payloadHash,now,planId]);
      if(!inserted.rows.length){
        const prior=(await c.query(`SELECT subject_id,message_sha256,status,response_json,updated_at,workflow_type,scope_id FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 FOR UPDATE`,[actor.tenantId,actor.userId,requestId])).rows[0];
        if(!prior||prior.subject_id!==planRow.subject_id||prior.message_sha256!==payloadHash||prior.workflow_type!=='REMEDIATION_TUTOR'||prior.scope_id!==planId)
          throw new TutorRuntimeError('TURN_IDEMPOTENCY_CONFLICT','Este identificador ya corresponde a otra solicitud. Conservé tu mensaje; inicia un envío nuevo si lo editaste.',409);
        if(prior.status==='COMPLETED'&&prior.response_json)return {result:{...prior.response_json,replayed:true}};
        const stale=prior.status==='PENDING'&&now-Number(prior.updated_at)>120000;
        if(stale)await c.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3`,[actor.tenantId,actor.userId,requestId,now]);
        throw new TutorRuntimeError(stale||prior.status==='UNKNOWN'?'TURN_RESULT_UNKNOWN':'TURN_IN_PROGRESS',stale||prior.status==='UNKNOWN'?'La solicitud pudo llegar al proveedor, pero su resultado no quedó confirmado. Consulta el estado antes de volver a generar.':'Daniela todavía está procesando esta solicitud. Consulta su estado antes de reenviarla.',409);
      }
      const other=(await c.query(`SELECT request_id FROM subject_tutor_turn_operations WHERE tenant_id=$1 AND user_id=$2 AND workflow_type='REMEDIATION_TUTOR' AND scope_id=$3 AND status='PENDING' AND request_id<>$4 LIMIT 1`,[actor.tenantId,actor.userId,planId,requestId])).rows[0];
      if(other)throw new TutorRuntimeError('TURN_IN_PROGRESS','Hay otra respuesta de refuerzo en curso. Espera o consulta el estado antes de enviar otra.',409);
      return {result:null};
    });
    if(operation.result)return operation.result;
    const activeGap =
      (input.sourceItemId && plan.gaps.find((g) => g.sourceItemId === input.sourceItemId)) ||
      plan.gaps[0];
    const objectiveId=activeGap?.learningObjectiveIds?.[0]||activeGap?.competencyIds?.[0]||'';
    const linkedAssignment=await withTenant(this.pool,actor.tenantId,async c=>(await c.query(`SELECT a.id,a.status,CASE WHEN a.scope_snapshot ? 'groupBatchId' AND p.status='ACTIVE' THEN v.config END AS guidance,
       b.proposal->'target'->'links'->'criteria'->0->>'name' AS criterion,
       b.proposal->'material'->>'question' AS transfer
      FROM subject_tutor_assignments a
      LEFT JOIN map_reinforcements b ON b.tenant_id=a.tenant_id AND b.id=a.scope_snapshot->>'groupBatchId' AND b.approved_at IS NOT NULL
      JOIN subject_tutor_profiles p ON p.tenant_id=a.tenant_id AND p.subject_id=a.subject_id AND p.id=a.profile_id
      LEFT JOIN subject_tutor_profile_versions v ON v.tenant_id=p.tenant_id AND v.subject_id=p.subject_id AND v.profile_id=p.id AND v.version_number=p.current_version_number
      WHERE a.tenant_id=$1 AND a.student_id=$2 AND a.source_plan_id=$3 AND a.source_revision=$4
        AND a.section_id=$5 AND a.offering_scope_key=$6 AND a.profile_scope_key=p.offering_scope_key
        AND a.status IN ('ASSIGNED','IN_PROGRESS') LIMIT 1`,
      [actor.tenantId,plan.studentId,plan.id,plan.sourceRevision,academicScope.sectionId,academicScope.policyScopeKey])).rows[0]||null);

    // Recover the learner's own source evidence from the immutable workshop session.
    // Never infer a concrete mistake from a diagnosis label alone.
    const sourceEvidence = activeGap?.evidenceId
      ? await withTenant(this.pool, actor.tenantId, async c => {
          const row = (await c.query(`SELECT student_response, observed_error, outcome_after_intervention, context
            FROM evidence_records WHERE tenant_id=$1 AND id=$2 AND student_id=$3 AND session_id=$4`,
            [actor.tenantId, activeGap.evidenceId, plan.studentId, plan.sourceSessionId])).rows[0];
          return row || null;
        })
      : null;
    const evidenceContext = sourceEvidence
      ? (() => {
          const raw = typeof sourceEvidence.context === 'string' ? JSON.parse(sourceEvidence.context) : sourceEvidence.context || {};
          return `Evidencia propia del estudiante (úsala sólo para explicar este caso): pregunta=${String(raw.question || '').slice(0,1200)}; respuesta=${String(sourceEvidence.student_response || '').slice(0,1800)}; observación evaluativa=${String(sourceEvidence.observed_error || '').slice(0,600)}; resultado=${String(sourceEvidence.outcome_after_intervention || '').slice(0,300)}`;
        })()
      : 'No se encontró una respuesta original verificable; pregunta al estudiante por su razonamiento antes de atribuirle un error específico.';
    const guidance=linkedAssignment?.guidance;
    const transfer=guidance&&linkedAssignment?.transfer?` Comprueba la transferencia con esta consigna: ${linkedAssignment.transfer}`:'';
    const scopePromptQuestion = `Refuerzo individual acotado — Competencias: ${tutorConfig.allowedCompetencyIds.join(', ')}; Objetivos: ${tutorConfig.allowedObjectiveIds.join(', ')}; Conceptos: ${tutorConfig.allowedConceptIds.join(', ')}. Razón diagnóstica: ${activeGap?.reason || 'Brecha confirmada'}. ${evidenceContext}${transfer}`;
    const interactionId=`rem_${crypto.createHash('sha256').update(`${actor.tenantId}:${actor.userId}:${requestId}`).digest('hex')}`;
    const acceptance=await recordStudentInteractionAccepted(this.pool,{tenantId:actor.tenantId,userId:actor.userId,role:actor.role},
      {interactionId,origin:'REINFORCEMENT',resourceId:plan.id});

    try{
      const live=await this.runtime.respondFormative({tenantId:actor.tenantId,userId:actor.userId,retrievalSessionId:`rem_ses_${plan.id}`,
        subjectId:plan.subjectId,
        title:`Refuerzo: ${plan.policySnapshot?.tutorScope?.workshopTitle||plan.id}`,
        config:{knowledgeMode:tutorConfig.knowledgeMode,knowledgeSourceIds:tutorConfig.knowledgeSourceIds,tutorRules:tutorConfig.tutorRules,objective:guidance?.objective||`Apoyo formativo limitado a objetivos ${tutorConfig.allowedObjectiveIds.join(', ')||'confirmados'} y conceptos ${tutorConfig.allowedConceptIds.join(', ')||'confirmados'}.`,concepts:tutorConfig.allowedConceptIds.join(', '),interactionPolicy:guidance?.interactionPolicy||tutorConfig.interactionPolicy,hintsPolicy:guidance?.hintsPolicy||tutorConfig.hintsPolicy,language:tutorConfig.language,outOfScope:tutorConfig.outOfScope},
        serverScope:scopePromptQuestion,studentMessage:input.studentMessage.trim(),history:plan.tutorHistory as any,
        ...(objectiveId?{formativeAssessment:{objectiveId,criterion:linkedAssignment?.criterion||activeGap?.reason||'Demostrar el objetivo de aprendizaje asignado.'}}:{}),
        usageContext:{workflowType:'REMEDIATION_TUTOR',workflowId:plan.id,stage:'RESPONSE',interactionId:acceptance?.interactionId,
          licensePeriodId:acceptance?.licensePeriodId||undefined}});
      const now=Date.now();
      return await withTenant(this.pool,actor.tenantId,async c=>{
        const current=(await c.query('SELECT policy_snapshot FROM remediation_plans WHERE tenant_id=$1 AND id=$2 AND student_id=$3 FOR UPDATE',[actor.tenantId,plan.id,actor.userId])).rows[0];
        if(!current)throw new TutorRuntimeError('NOT_FOUND','El plan de refuerzo ya no está disponible.',404);
        const snapshot=typeof current.policy_snapshot==='string'?JSON.parse(current.policy_snapshot):current.policy_snapshot||{};
        const oldHistory=Array.isArray(snapshot.tutorHistory)?snapshot.tutorHistory:[];
        const history=[...oldHistory,{role:'me',text:input.studentMessage.trim(),timestamp:now},{role:'ai',text:live.reply,timestamp:now+1}];
        await c.query('UPDATE remediation_plans SET policy_snapshot=$3::jsonb WHERE tenant_id=$1 AND id=$2',[actor.tenantId,plan.id,JSON.stringify({...snapshot,tutorHistory:history})]);
        if(guidance)await c.query(`UPDATE subject_tutor_assignments SET status='IN_PROGRESS',
          started_at=COALESCE(started_at,$3),updated_at=$3 WHERE tenant_id=$1 AND id=$2 AND status='ASSIGNED'`,
          [actor.tenantId,linkedAssignment.id,now]);
        const check=live.check;
        let learningState:null|{objectiveId:string;stage:string;comprehensionBps:number;independentChecks:number;transferPassed:boolean;readinessRevision:number}=null;
        if(linkedAssignment&&check&&check.objectiveId===objectiveId&&check.independence!=='UNCONFIRMED'){
          // A fresh request ID must not let an exact duplicate response count as
          // a second independent demonstration of the same objective.
          const normalizedAnswer=input.studentMessage.normalize('NFKC').trim().replace(/\s+/g,' ').toLocaleLowerCase(tutorConfig.language);
          const answerFingerprint=crypto.createHash('sha256').update(normalizedAnswer).digest('hex');
          const evidenceId=`rtcheck:${objectiveId}:${answerFingerprint}`.slice(0,128);
          const eventId=`stpe_${crypto.createHash('sha256').update(`${linkedAssignment.id}:${objectiveId}:${evidenceId}:${plan.sourceRevision}`).digest('hex').slice(0,32)}`;
          await c.query(`INSERT INTO subject_tutor_progress_events(tenant_id,id,assignment_id,objective_id,evidence_id,source_revision,achievement_bps,independence,event_source,observed_at,metadata)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,'REINFORCEMENT_CHECK',$9,$10::jsonb) ON CONFLICT(tenant_id,assignment_id,objective_id,evidence_id,source_revision) DO NOTHING`,
            [actor.tenantId,eventId,linkedAssignment.id,objectiveId,evidenceId,plan.sourceRevision,check.achievementBps,check.independence,now,JSON.stringify({requestId,planId:plan.id,sourceItemId:activeGap?.sourceItemId,evidenceSummary:check.evidenceSummary,transferCheck:Boolean(check.isTransferCheck),formativeOnly:true})]);
          const progress=(await c.query(`SELECT COALESCE(AVG(achievement_bps),0)::int AS mastery,
              COUNT(*) FILTER(WHERE independence='INDEPENDENT' AND achievement_bps>=8000)::int AS independent_checks,
              BOOL_OR(independence='INDEPENDENT' AND achievement_bps>=8000 AND metadata->>'transferCheck'='true') AS transfer_passed
            FROM subject_tutor_progress_events WHERE tenant_id=$1 AND assignment_id=$2 AND objective_id=$3 AND event_source='REINFORCEMENT_CHECK'`,
            [actor.tenantId,linkedAssignment.id,objectiveId])).rows[0];
          const policyRow=(await c.query('SELECT config,revision FROM subject_tutor_reinforcement_policies WHERE tenant_id=$1 AND subject_id=$2 AND offering_scope_key=$3',[actor.tenantId,plan.subjectId,academicScope.policyScopeKey])).rows[0];
          const policy=typeof policyRow?.config==='string'?JSON.parse(policyRow.config):policyRow?.config||{};
          const threshold=Math.max(1,Math.min(10000,Number(policy.readinessThresholdBps)||8000));
          const minimum=Math.max(1,Math.min(10,Number(policy.minIndependentChecks)||2));
          const ready=Number(progress.mastery)>=threshold&&Number(progress.independent_checks)>=minimum&&(!policy.requireTransferCheck||progress.transfer_passed===true);
          const priorState=(await c.query(`SELECT stage,readiness_revision FROM subject_tutor_learning_states WHERE tenant_id=$1 AND assignment_id=$2 AND objective_id=$3 FOR UPDATE`,
            [actor.tenantId,linkedAssignment.id,objectiveId])).rows[0];
          const readinessRevision=ready?Math.max(1,Number(priorState?.readiness_revision||0)+(priorState?.stage==='READY'?0:1)):Number(priorState?.readiness_revision||0);
          await c.query(`INSERT INTO subject_tutor_learning_states(tenant_id,assignment_id,objective_id,stage,comprehension_bps,independent_checks,transfer_passed,readiness_revision,policy_revision,state_snapshot,updated_at)
            VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11) ON CONFLICT(tenant_id,assignment_id,objective_id) DO UPDATE SET
            stage=EXCLUDED.stage,comprehension_bps=EXCLUDED.comprehension_bps,independent_checks=EXCLUDED.independent_checks,transfer_passed=EXCLUDED.transfer_passed,
            readiness_revision=GREATEST(subject_tutor_learning_states.readiness_revision,EXCLUDED.readiness_revision),policy_revision=EXCLUDED.policy_revision,state_snapshot=EXCLUDED.state_snapshot,updated_at=EXCLUDED.updated_at`,
            [actor.tenantId,linkedAssignment.id,objectiveId,ready?'READY':'PRACTICE',Number(progress.mastery),Number(progress.independent_checks),Boolean(progress.transfer_passed),readinessRevision,Number(policyRow?.revision||0),JSON.stringify({thresholdBps:threshold,minIndependentChecks:minimum,sourcePlanId:plan.id,sourceItemId:activeGap?.sourceItemId}),now]);
          learningState={objectiveId,stage:ready?'READY':'PRACTICE',comprehensionBps:Number(progress.mastery),independentChecks:Number(progress.independent_checks),transferPassed:Boolean(progress.transfer_passed),readinessRevision};
          if(ready&&priorState?.stage!=='READY'){
            const eventId=`evt_${crypto.createHash('sha256').update(`${actor.tenantId}:${linkedAssignment.id}:${objectiveId}:${readinessRevision}`).digest('hex').slice(0,32)}`;
            await c.query(`INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at,retry_count)
              VALUES($1,$2,'reinforcement_validation_ready',$3::jsonb,'PENDING',$4,0) ON CONFLICT(tenant_id,id) DO NOTHING`,
              [eventId,actor.tenantId,JSON.stringify({tenantId:actor.tenantId,assignmentId:linkedAssignment.id,planId:plan.id,sourceRevision:plan.sourceRevision,objectiveId,readinessRevision}),now]);
          }
        }
        const response={success:true,requestId,planId:plan.id,studentId:plan.studentId,reply:live.reply,action:live.action,check:live.check||null,learningState,generatedBy:live.generatedBy,referencedSources:live.referencedSources,sourceIds:live.sourceIds,tutorScope:tutorConfig,history};
        await c.query(`UPDATE subject_tutor_turn_operations SET status='COMPLETED',response_json=$4::jsonb,updated_at=$5 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND workflow_type='REMEDIATION_TUTOR'`,[actor.tenantId,actor.userId,requestId,JSON.stringify(response),now+1]);
        return response;
      });
    }catch(error){
      try{await withTenant(this.pool,actor.tenantId,c=>c.query(`UPDATE subject_tutor_turn_operations SET status='UNKNOWN',updated_at=$4 WHERE tenant_id=$1 AND user_id=$2 AND request_id=$3 AND status='PENDING'`,[actor.tenantId,actor.userId,requestId,Date.now()]).then(()=>undefined))}catch{}
      throw error;
    }
  }
}
