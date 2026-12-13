import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { FinalEvaluation, ValidationError } from '@plataforma/domain';
import { EvaluationService, type EvaluationServiceResult } from '@plataforma/agents';
import { AiRuntime } from '../../services/ai-runtime.js';
import { resolveWorkshopLanguage, workshopLanguageInstruction, type EvaluationMode, type EvaluationTechnicalResult } from '@plataforma/contracts';
import { RagService } from '../rag.js';
import { buildQuestionEvaluationSnapshot, resolveEvidenceContext, resolveSessionEvidenceContext } from './evidence-context.js';
import { decideAutomaticQuestionPublication } from './automatic-decision.js';
import { appendReviewEvent } from './review-context.js';
import { publishEvaluationInTransaction } from './publish-evaluation.js';

export class EvaluationForbiddenError extends Error {
  readonly status = 403;
  readonly code = 'FORBIDDEN';
}

export interface EvaluateEvidenceCommand {
  tenantId: string;
  userId: string;
  isSuperAdmin?: boolean;
  assignmentId?: string;
  sessionId: string;
  evidenceId?: string;
  sessionRevision?: number;
  executionSource?:'HTTP'|'WORKER';
}

export interface EvaluateEvidenceResult {
  evaluationId: string;
  status: string;
  evalMode: string;
  score: number | null;
  confidence: number;
  proposal?: any;
  error?: string;
  technical?: EvaluationTechnicalResult;
  snapshotHash?: string;
  sessionRevision?: number;
  replayed?: boolean;
  ignored?: boolean;
  automaticDecision?:ReturnType<typeof decideAutomaticQuestionPublication>;
}

/** The caller holds the session lock throughout this local, deterministic transaction. */
async function aggregateQuestionWorkshop(client:pg.PoolClient, command:EvaluateEvidenceCommand, prepared:any):Promise<EvaluateEvidenceResult> {
  const { session,assignment,version,config } = prepared;
  const { tenantId,sessionId } = command;
  const evalMode = config.evalMode || assignment.eval_mode || 'Híbrida';
  const previous = (await client.query('SELECT * FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE;', [tenantId,sessionId])).rows[0];
  const evaluationId = previous?.id || `eval_${crypto.randomUUID()}`;
  if (command.sessionRevision != null && command.sessionRevision !== Number(session.version)) {
    return { evaluationId:previous?.id || '',status:'STALE_IGNORED',evalMode,score:null,confidence:0,ignored:true,
      sessionRevision:Number(session.version),technical:{kind:'SUCCESS',evaluationId:previous?.id || ''} };
  }
  if (previous && ['APPROVED','MODIFIED','PUBLISHED'].includes(previous.status)) {
    return { evaluationId,status:previous.status,evalMode:previous.eval_mode,score:previous.final_score == null ? null : Number(previous.final_score),
      confidence:Number(previous.ai_confidence),replayed:true,sessionRevision:Number(session.version),technical:{kind:'SUCCESS',evaluationId} };
  }
  if (command.evidenceId) throw new ValidationError('QUESTION_HELP_V1 se evalúa mediante el cierre global de la sesión.');
  if (session.status !== 'COMPLETED') throw new ValidationError('Completa la sesión antes de solicitar la evaluación global.');
  const items=await client.query('SELECT * FROM workshop_version_items WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3 ORDER BY phase_index,item_index', [tenantId,version.workshop_id,session.workshop_version_number]);
  const results=await client.query('SELECT * FROM workshop_item_results WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id', [tenantId,sessionId]);
  const helps=await client.query('SELECT * FROM workshop_help_deliveries WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index', [tenantId,sessionId]);
  const responses=await client.query('SELECT * FROM workshop_item_responses WHERE tenant_id=$1 AND session_id=$2 ORDER BY item_id,cycle_index', [tenantId,sessionId]);
  const mappings=await client.query(`SELECT item_id,'COMPETENCY' AS relation_kind,competency_id AS related_id FROM workshop_item_competencies WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'OBJECTIVE',objective_id FROM workshop_item_objectives WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'CONCEPT',concept_id FROM workshop_item_concepts WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    UNION ALL SELECT item_id,'CURRICULUM_CRITERION',criterion_id FROM workshop_item_curriculum_criteria WHERE tenant_id=$1 AND workshop_id=$2 AND version_number=$3
    ORDER BY item_id,relation_kind,related_id`, [tenantId,version.workshop_id,session.workshop_version_number]);
  const assessmentRevision=(await client.query(`SELECT * FROM session_component_assessment_revisions WHERE tenant_id=$1 AND session_id=$2
    AND applied_session_revision=$3 AND source_workshop_version=$4 ORDER BY revision_number DESC LIMIT 1`,
    [tenantId,sessionId,session.version,session.workshop_version_number])).rows[0];
  const { snapshot,score,snapshotHash } = buildQuestionEvaluationSnapshot({ session,version,config,items:items.rows,results:results.rows,
    helps:helps.rows,responses:responses.rows,mappings:mappings.rows,evidence:prepared.evidenceRows,assessmentRevision });
  const runId = `run_q_${crypto.createHash('sha256').update(`${tenantId}:${sessionId}:${snapshotHash}`).digest('hex').slice(0,56)}`;
  const replay = (await client.query('SELECT audit_trail FROM evaluation_runs WHERE tenant_id=$1 AND id=$2', [tenantId,runId])).rows[0];
  if (replay) {
    const audit = typeof replay.audit_trail === 'string' ? JSON.parse(replay.audit_trail) : replay.audit_trail;
    return { ...audit.result,replayed:true };
  }
  const confidence = score.complete ? Math.min(...results.rows.map(row => Number(row.verification?.confidence ?? 0))) : 0;
  const automaticDecision=decideAutomaticQuestionPublication({evalMode,policySnapshot:snapshot.policySnapshot,complete:score.complete,
    results:results.rows,minConfidence:config.minConfidence,initiatedById:command.executionSource==='WORKER'?session.student_id:command.userId,
    executionSource:command.executionSource||'HTTP'});
  const proposal = score.complete ? { scoringPolicy:'QUESTION_HELP_V1',suggestedScore:score.publishedGrade,
    publishedGradeExact:score.publishedGradeExact,exactGrade:score.exactGrade,confidence,criterionResults:[],
    rationale:automaticDecision.publish?'Puntuación determinista autorizada por la política institucional.':'Puntuación determinista de los resultados y ayudas registrados; pendiente de revisión docente.',
    items:score.items,coverage:score.coverage,exactSubtotalPoints:score.exactSubtotalPoints,exactTotalMaxPoints:score.exactTotalMaxPoints } : undefined;
  const reasons = automaticDecision.reasons.length?automaticDecision.reasons:['AUTOMATIC_PUBLICATION_AUTHORIZED'];
  const decision=automaticDecision.publish?'AUTO_APPROVED':'ESCALATED_TO_TEACHER';
  const result:EvaluateEvidenceResult = { evaluationId,status:automaticDecision.publish?'PUBLISHED':'PENDING_REVIEW',evalMode,
    score:automaticDecision.publish?score.publishedGrade:null,confidence,proposal,snapshotHash,automaticDecision,
    sessionRevision:Number(session.version),technical:score.complete ? {kind:'SUCCESS',evaluationId} : {kind:'PEDAGOGICAL_REVIEW',reason:reasons[0]} };
  // Migration 0017 preserves the official 0..4-decimal projection; the exact rational remains in JSON.
  const legacyProjection = score.publishedGrade;
  const now = Date.now();
  await client.query(`INSERT INTO evaluation_runs(id,tenant_id,assignment_id,student_id,session_id,policy_version,decision,
    reasons,confidence,suggested_score,proposal,audit_trail,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
    [runId,tenantId,session.assignment_id,session.student_id,sessionId,'question-help-1',decision,reasons,confidence,
      legacyProjection,proposal?JSON.stringify(proposal):null,JSON.stringify({scope:'WORKSHOP',snapshotHash,sessionRevision:Number(session.version),snapshot,result}),now]);
  await client.query(`INSERT INTO final_evaluations(id,tenant_id,assignment_id,student_id,session_id,eval_mode,status,
    ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,created_at,criterion_results,decision,reasons,policy_version)
    VALUES($1,$2,$3,$4,$5,$6,'PENDING_REVIEW',NULL,$7,$8,$9,$10,$11,$13,$12,'question-help-1')
    ON CONFLICT(tenant_id,session_id) DO UPDATE SET status=EXCLUDED.status,ai_proposed_level=NULL,
      ai_confidence=EXCLUDED.ai_confidence,ai_suggested_score=EXCLUDED.ai_suggested_score,ai_rationale=EXCLUDED.ai_rationale,
      criterion_results=EXCLUDED.criterion_results,decision=EXCLUDED.decision,reasons=EXCLUDED.reasons,policy_version=EXCLUDED.policy_version`,
    [evaluationId,tenantId,session.assignment_id,session.student_id,sessionId,evalMode,confidence,legacyProjection,
      proposal?.rationale || reasons[0],now,JSON.stringify(score.items),reasons,decision]);
  if(automaticDecision.publish) {
    const row=(await client.query(`SELECT e.*,a.section_id,a.workshop_id FROM final_evaluations e
      JOIN workshop_assignments a ON a.tenant_id=e.tenant_id AND a.id=e.assignment_id WHERE e.tenant_id=$1 AND e.id=$2`,[tenantId,evaluationId])).rows[0];
    row.scoring_policy=session.scoring_policy;
    const actor={tenantId,evaluationId,teacherId:automaticDecision.initiatedById};
    const note='Decisión automática de la política institucional; no representa una revisión docente.';
    const revision=await appendReviewEvent(client,actor,row,'APPROVE',{status:'APPROVED',finalScore:score.publishedGrade,
      reviewedById:null,automaticDecision},note);
    await client.query(`UPDATE final_evaluations SET status='APPROVED',final_score=$3,teacher_note=NULL,reviewed_by_id=NULL,
      reviewed_at=NULL,review_revision=$4,reviewed_session_revision=$5 WHERE tenant_id=$1 AND id=$2`,
      [tenantId,evaluationId,score.publishedGradeExact,revision,session.version]);
    const approved={...row,status:'APPROVED',final_score:score.publishedGradeExact,teacher_note:null,reviewed_by_id:null,
      reviewed_at:null,review_revision:revision,reviewed_session_revision:session.version};
    await publishEvaluationInTransaction(client,actor,{row:approved,session},automaticDecision);
  }
  return result;
}

export class EvaluateEvidenceUseCase {
  constructor(private readonly pool: pg.Pool) {}

  async execute(command: EvaluateEvidenceCommand): Promise<EvaluateEvidenceResult> {
    const { tenantId, userId, isSuperAdmin, sessionId } = command;
    if (command.sessionRevision != null && (!Number.isInteger(command.sessionRevision) || command.sessionRevision < 1)) {
      throw new ValidationError('La revisión de sesión debe ser un entero positivo.');
    }
    const prepared = await withTenant(this.pool, tenantId, async client => {
      // Read an immutable snapshot; remote calls must not hold the learner's lock.
      const sessions = await client.query(
        'SELECT * FROM learning_sessions WHERE id = $1 AND tenant_id = $2 FOR UPDATE;',
        [sessionId, tenantId]
      );
      if (!sessions.rowCount) throw new ValidationError('Sesión de aprendizaje no encontrada.');
      const session = sessions.rows[0];
      if (command.assignmentId && command.assignmentId !== session.assignment_id) {
        throw new ValidationError('La asignación no corresponde a la sesión.');
      }
      const assignmentId = session.assignment_id;
      const studentId = session.student_id;
      const assignments = await client.query(
        `SELECT a.*, cs.teacher_id FROM workshop_assignments a
         JOIN class_sections cs ON cs.id = a.section_id AND cs.tenant_id = a.tenant_id
         WHERE a.id = $1 AND a.tenant_id = $2;`, [assignmentId, tenantId]
      );
      if (!assignments.rowCount) throw new ValidationError('Asignación no encontrada.');
      const assignment = assignments.rows[0];
      if (!isSuperAdmin && assignment.teacher_id !== userId) {
        const actor = await client.query('SELECT role FROM users WHERE tenant_id = $1 AND id = $2;', [tenantId, userId]);
        if (actor.rows[0]?.role !== 'admin') throw new EvaluationForbiddenError('No tienes acceso a la evaluación de esta sección.');
      }
      const versions = await client.query(
        `SELECT v.*, w.title, w.subject_id FROM workshop_versions v
         JOIN workshops w ON w.id = v.workshop_id AND w.tenant_id = v.tenant_id
         WHERE v.tenant_id = $1 AND v.workshop_id = $2 AND v.version_number = $3;`,
        [tenantId, assignment.workshop_id, session.workshop_version_number]
      );
      if (!versions.rowCount) throw new ValidationError('Versión publicada de la sesión no encontrada.');
      const version = versions.rows[0];
      const config = typeof version.config === 'string' ? JSON.parse(version.config) : version.config || {};
      if (session.scoring_policy !== 'QUESTION_HELP_V1' && !command.evidenceId) {
        const previous = (await client.query('SELECT * FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE;', [tenantId,sessionId])).rows[0];
        if (previous && ['APPROVED','MODIFIED','PUBLISHED'].includes(previous.status)) {
          const completedResult:EvaluateEvidenceResult = { evaluationId:previous.id,status:previous.status,evalMode:previous.eval_mode,
            score:previous.final_score==null?null:Number(previous.final_score),confidence:Number(previous.ai_confidence),replayed:true,
            technical:{kind:'SUCCESS',evaluationId:previous.id} };
          return {completedResult};
        }
      }
      const evidenceRows = await client.query(
        `SELECT * FROM evidence_records WHERE tenant_id = $1 AND session_id = $2
          AND student_id = $3 AND assignment_id = $4 ${command.evidenceId ? 'AND id = $5' : ''}
          ORDER BY created_at DESC;`,
        command.evidenceId ? [tenantId, sessionId, studentId, assignmentId, command.evidenceId] : [tenantId, sessionId, studentId, assignmentId]
      );
      if (command.evidenceId && evidenceRows.rowCount !== 1) {
        throw new ValidationError('La evidencia no pertenece a esta sesión.');
      }
      if (session.scoring_policy === 'QUESTION_HELP_V1') {
        return { completedResult:await aggregateQuestionWorkshop(client,command,{session,assignment,version,config,evidenceRows:evidenceRows.rows}) };
      }
      if (!command.evidenceId && session.status !== 'COMPLETED') throw new ValidationError('Completa la sesión antes de solicitar la evaluación global.');
      const evidence = command.evidenceId
        ? { ...resolveEvidenceContext(config, session.workshop_version_number, evidenceRows.rows[0]), mathEvidence: undefined }
        : resolveSessionEvidenceContext(config, session.workshop_version_number, evidenceRows.rows);
      return { session, assignment, assignmentId, studentId, version, config, evidence };
    });
      if ('completedResult' in prepared) return prepared.completedResult!;
      const { session, assignment, assignmentId, studentId, version, config, evidence } = prepared;
      const workshopLanguage=resolveWorkshopLanguage(config.language??config.lang);
      const isFinal = !command.evidenceId;
      const configuredEvalMode = config.evalMode || assignment.eval_mode;
      const evalMode: EvaluationMode = ['Manual', 'Automática', 'Híbrida'].includes(configuredEvalMode) ? configuredEvalMode : 'Híbrida';
      const runId = `run_${crypto.randomUUID()}`;
      const now = Date.now();
      let result: EvaluationServiceResult | undefined;
      let technicalError: string | undefined;
      if (evalMode !== 'Manual') {
      try {
        const rag = await new RagService(this.pool).retrieve({ tenantId,sessionKey:sessionId,actorId:userId,purpose:'EVALUATION',
          workshopVersion: { subjectId: version.subject_id, config }, query: evidence.question });
        if (rag.isBlockedByStrictDocs) throw new Error('No hay fuentes docentes suficientes para evaluar en modo documental.');
        const service = new EvaluationService({
          complete: async params => {
            let response;
            try { response = await AiRuntime.dispatch({
              requestId: crypto.randomUUID(), correlationId: runId, tenantId, userId, sessionId,
              agentType: 'EvaluatorAgent', taskType: 'normalize_evidence', policyVersion: 'evaluation-context-1',
              usageContext:{workflowId:runId,workflowType:'WORKSHOP_EVALUATION',stage:'semantic_evaluation'},
              contextReferences: [...('evidenceIds' in evidence.reference ? evidence.reference.evidenceIds : [evidence.reference.evidenceId]), ...rag.retrieved.map(c => c.id)],
              input: { systemPrompt: `${version.evaluator_prompt_spec || ''}\n${rag.governanceClause}\n${params.systemPrompt}\n${workshopLanguageInstruction(workshopLanguage)}`, prompt: params.userPrompt },
              constraints: { language: workshopLanguage, maxOutputTokens: params.maxTokens, temperature: 0, requireLiveProvider: true }
            });
            if (response.status !== 'COMPLETED' || typeof response.output?.reply !== 'string') throw new Error('El proveedor no entregó una evaluación válida.');
            if (['mock', 'mock-provider'].includes(response.modelMetadata.provider)) throw new Error('La evaluación requiere un proveedor de IA configurado.');
            } catch(error) {
              // The normalizer contains extraction failures. Preserve infrastructure
              // failures separately so the durable worker can retry them.
              technicalError=error instanceof Error?error.message:'El proveedor no está disponible.';
              throw error;
            }
            return { text: response.output.reply };
          }
        });
        const rubricCriteria = config.rubricCriteria || config.rubric?.criteria || [];
        if (!rubricCriteria.length) throw new Error('La versión publicada no tiene una rúbrica de evaluación.');
        result = await service.evaluate({
          workshopTitle: version.title, phaseName: evidence.phaseName, question: evidence.question,
          studentResponse: evidence.studentResponse, expectedSolution: evidence.expectedSolution,
          mathVerification: evidence.mathVerification, mathEvidence: evidence.mathEvidence, evidenceContext: evidence.evidenceContext,
          mathVerificationPrecomputed:evidence.mathVerificationPrecomputed,
          mathVerificationMode:evidence.mathVerificationMode,mathVerificationReviewReason:evidence.mathVerificationReviewReason,
          effortTolerancePercent: config.effortTolerancePercent,
          rubricCriteria, rigorLevel: config.rigorLevel, assignmentEvalMode: evalMode,
          tenantAutoAllowed: false, minConfidence: config.minConfidence ?? assignment.min_confidence ?? 75,
          ragContextChunks: rag.retrieved
        });
      } catch (err) {
        technicalError = err instanceof Error ? err.message : 'No se pudo evaluar la evidencia.';
      }
      }
      const proposed = result?.proposal;
      const proposal = proposed && Number.isFinite(proposed.suggestedScore) && proposed.suggestedScore >= 0 && proposed.suggestedScore <= 5
        && (result?.confidence || 0) > 0 ? proposed : undefined;
      const decision = technicalError ? 'TECHNICAL_FAILURE' : result?.decision || 'ESCALATE_TO_TEACHER';
      const reasons = technicalError ? ['IA_UNAVAILABLE_OR_ERROR'] : evalMode==='Manual'?['MANUAL_EVALUATION_REQUIRED']:result?.reasons || ['NO_PROPOSAL_GENERATED'];
      const policyVersion = result?.policyVersion || 'evaluation-context-1';
    return withTenant(this.pool, tenantId, async client => {
      const current = await client.query('SELECT version,status FROM learning_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE;', [tenantId,sessionId]);
      if (!current.rowCount || (isFinal && (current.rows[0].status !== 'COMPLETED' || current.rows[0].version !== session.version))) {
        throw new ValidationError('La sesión cambió durante la evaluación; vuelve a intentarlo.');
      }
      const previous = (await client.query('SELECT * FROM final_evaluations WHERE tenant_id=$1 AND session_id=$2 FOR UPDATE;', [tenantId,sessionId])).rows[0];
      const evalId = previous?.id || `eval_${crypto.randomUUID()}`;
      await client.query(
        `INSERT INTO evaluation_runs (id,tenant_id,assignment_id,student_id,session_id,policy_version,decision,
          reasons,confidence,suggested_score,proposal,audit_trail,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13);`,
        [runId,tenantId,assignmentId,studentId,sessionId,policyVersion,decision,reasons,
          proposal?.confidence ?? 0,proposal?.suggestedScore ?? null,proposal ? JSON.stringify(proposal) : null,
          JSON.stringify({ ...result?.auditTrail, ...evidence.reference, scope: isFinal ? 'WORKSHOP' : 'ITEM', error: technicalError }),now]
      );
      // An item proposal is audit evidence, never the workshop's final grade.
      const technical:EvaluationTechnicalResult = technicalError ? {kind:'TRANSIENT_FAILURE',code:'EVALUATION_PROVIDER_UNAVAILABLE',retryable:true}
        : proposal ? {kind:'SUCCESS',evaluationId:evalId} : {kind:'PEDAGOGICAL_REVIEW',reason:reasons.join(', ')};
      if (!isFinal) return { evaluationId: previous?.id || runId, status: technicalError?'FAILED_TECHNICAL':'EVIDENCE_EVALUATED', evalMode, score: null, confidence: proposal?.confidence ?? 0, proposal, error: technicalError,technical };
      if (previous && ['APPROVED','MODIFIED','PUBLISHED'].includes(previous.status)) {
        return { evaluationId: previous.id, status: previous.status, evalMode: previous.eval_mode,
          score: previous.final_score == null ? null : Number(previous.final_score), confidence: Number(previous.ai_confidence),replayed:true,technical:{kind:'SUCCESS',evaluationId:previous.id} as EvaluationTechnicalResult };
      }
      // Failure/uncertainty has no numerical proposal, and every generated proposal awaits review.
      const evaluation = new FinalEvaluation(evalId, tenantId, assignmentId, studentId, sessionId, evalMode,
        technicalError ? 'FAILED_TECHNICAL' : 'PENDING_REVIEW', proposal?.level ?? null,
        proposal?.confidence ?? 0, proposal?.suggestedScore ?? null,
        technicalError || proposal?.rationale || reasons.join(', '), null, null, undefined, null, null, now);
      await client.query(
        `INSERT INTO final_evaluations (id,tenant_id,assignment_id,student_id,session_id,eval_mode,status,
          ai_proposed_level,ai_confidence,ai_suggested_score,ai_rationale,created_at,criterion_results,decision,reasons,policy_version)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (tenant_id,session_id) DO UPDATE SET status=EXCLUDED.status,
          ai_proposed_level=EXCLUDED.ai_proposed_level,ai_confidence=EXCLUDED.ai_confidence,
          ai_suggested_score=EXCLUDED.ai_suggested_score,ai_rationale=EXCLUDED.ai_rationale,
          criterion_results=EXCLUDED.criterion_results,decision=EXCLUDED.decision,reasons=EXCLUDED.reasons,policy_version=EXCLUDED.policy_version;`,
        [evalId,tenantId,assignmentId,studentId,sessionId,evalMode,evaluation.status,evaluation.aiProposedLevel,
          evaluation.aiConfidence,evaluation.aiSuggestedScore,evaluation.aiRationale,now,
          JSON.stringify(proposal?.criterionResults || []),decision,reasons,policyVersion]
      );
      return { evaluationId: evalId, status: evaluation.status, evalMode, score: null,
        confidence: evaluation.aiConfidence, proposal, error: technicalError || (!proposal ? reasons.join(', ') : undefined),technical };
    });
  }
}
