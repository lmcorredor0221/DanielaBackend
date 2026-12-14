import {graphCase} from '@plataforma/contracts';
import {brokenGraphInput} from '@plataforma/contracts';
import type pg from 'pg';
import crypto from 'node:crypto';
import { TutorAgent } from '@plataforma/agents';
import type { TutorTurnResult } from '@plataforma/contracts';
import { LearningSession } from '@plataforma/domain';
import type { MathVerificationResolution } from '@plataforma/domain';
import { withTenant } from '../db/tenant-context.js';
import { createTutorRuntime, TutorRuntime, TutorRuntimeError } from './tutor-runtime.js';
import { applyTutorReply, applyTutorReplyWithMathVerification } from './tutor-progress.js';
import { finalizeMathVerificationTrace, isAmbiguousMathAudit, isBoundMathAudit, resolveMathVerificationForAnswer, verifyMathAnswer } from './math-verification.service.js';
import { executeQuestionWorkshopTurn } from './question-workshop-turn.js';
import { recordStudentInteractionAccepted } from './licensing/record-student-interaction.js';
import { AcademicOfferingAccessService } from './academic/subject-offering-access.service.js';
import { admitInteractiveTutorTurn } from './tutor-turn-admission.js';

export class SessionNotFoundError extends Error {
  public readonly code = 'NOT_FOUND';
  public readonly status = 404;
  constructor(message = 'Sesión no encontrada') {
    super(message);
    this.name = 'SessionNotFoundError';
  }
}

export class SessionClosedError extends Error {
  public readonly code = 'SESSION_CLOSED';
  public readonly status = 400;
  constructor(message = 'La sesión no se encuentra activa para recibir turnos.') {
    super(message);
    this.name = 'SessionClosedError';
  }
}

export class AiUnavailableError extends Error {
  public readonly code = 'AI_UNAVAILABLE';
  public readonly status = 503;
  constructor(message = 'El servicio de IA no se encuentra disponible temporalmente.') {
    super(message);
    this.name = 'AiUnavailableError';
  }
}

export interface SubmitTurnCommand {
  tenantId: string;
  studentId: string;
  userRole?: string;
  sessionId: string;
  studentMessage: string;
  idempotencyKey?: string;
  simulateAiFailure?: boolean;
  hintOnly?: boolean;
  intent?: 'SUBMIT_ANSWER'|'REQUEST_HELP'|'REQUEST_REVIEW_AND_CONTINUE'|'CLARIFY_STATEMENT'|'ACKNOWLEDGE';
  itemId?: string;
  expectedRevision?: number;
  unableToAnswer?: boolean;
}

export interface SubmitTurnResult {
  scoringPolicy?:string;
  currentItemResult?:unknown;
  itemResults?:unknown[];
  permittedIntents?:readonly string[];
  completed?:boolean;
  success: boolean;
  agent: string;
  sessionId: string;
  reply: string;
  interventionType: string;
  nextAction: string;
  evidenceCandidate?: any;
  observations?: string[];
  referencedSources?: string[];
  sourceIds?: string[];
  generatedBy?: string;
  sessionStats: {
    currentPhaseIndex: number;
    currentItemIndex: number;
    attemptsCount: number;
    hintsCount: number;
    totalAttempts: number;
    totalHints: number;
    messagesCount: number;
    status: string;
  };
}

/**
 * Filtra regexes que solo evalúan longitud genérica sin contenido específico (anti-spoiler de avance falso).
 */
function sanitizeItemRegexes(regexes: string[]): string[] {
  if (!Array.isArray(regexes)) return [];
  return regexes.filter((r) => {
    if (!r || typeof r !== 'string') return false;
    const trimmed = r.trim();
    // Descartar regexes triviales basadas en longitud tipo .{20,}, ^.{15,}$, .*, .+
    if (/^\^?\.{\s*\d+\s*,\s*\d*\s*}\$?$/.test(trimmed)) return false;
    if (/^\^?\.\*?\+?\$?$/.test(trimmed)) return false;
    return true;
  });
}

export class SubmitTurnUseCase {
  constructor(private readonly pool: pg.Pool, private readonly runtime: TutorRuntime = createTutorRuntime(pool)) {}

  async execute(command: SubmitTurnCommand): Promise<SubmitTurnResult> {
    return admitInteractiveTutorTurn(() => this.executeAdmitted(command));
  }

  private async executeAdmitted(command: SubmitTurnCommand): Promise<SubmitTurnResult> {
    const {
      tenantId,
      studentId,
      userRole = 'estudiante',
      sessionId,
      studentMessage,
      idempotencyKey,
      simulateAiFailure = false,
      hintOnly = false
    } = command;

    if (!sessionId || !sessionId.trim()) {
      throw new SessionNotFoundError();
    }

    if (simulateAiFailure) {
      throw new AiUnavailableError();
    }

    const now = Date.now();
    const scopedKey = idempotencyKey?.trim()
      ? crypto.createHash('sha256').update(`${tenantId}:${studentId}:${sessionId}:${hintOnly}:${idempotencyKey.trim()}`).digest('hex') : undefined;

    return withTenant(this.pool, tenantId, async (client) => {
      // Serialize turns and verify ownership before replaying an idempotent response.
      const sesRes = await client.query(
        'SELECT * FROM learning_sessions WHERE tenant_id = $1 AND id = $2 FOR UPDATE;',
        [tenantId, sessionId]
      );

      if (sesRes.rows.length === 0) {
        throw new SessionNotFoundError();
      }

      const sessionRow = sesRes.rows[0];

      // Ocultamiento: solo el dueño de la sesión (o admin) puede interactuar
      if (userRole !== 'admin' && sessionRow.student_id !== studentId) {
        throw new SessionNotFoundError();
      }

      if(sessionRow.scoring_policy==='QUESTION_HELP_V1') {
        return executeQuestionWorkshopTurn(client,sessionRow,command,this.runtime,this.pool);
      }

      if (scopedKey) {
        const idempRes = await client.query('SELECT response_body FROM idempotency_keys WHERE tenant_id = $1 AND key = $2 AND expires_at > $3;', [tenantId, scopedKey, now]);
        if (idempRes.rows.length > 0) {
          const body = idempRes.rows[0].response_body;
          return typeof body === 'string' ? JSON.parse(body) : body;
        }
      }

      if (sessionRow.status !== 'ACTIVE') {
        throw new SessionClosedError();
      }

      // 3. Cargar asignación y versión inmutable
      const asgRes = await client.query(
        `SELECT a.*, w.subject_id, w.title
         FROM workshop_assignments a
         JOIN workshops w ON w.tenant_id = a.tenant_id AND w.id = a.workshop_id
         WHERE a.tenant_id = $1 AND a.id = $2 AND a.status = $3;`,
        [tenantId, sessionRow.assignment_id, 'PUBLISHED']
      );

      if (asgRes.rows.length === 0) {
        throw new SessionNotFoundError('Asignación del taller no encontrada o no publicada.');
      }

      const assignment = asgRes.rows[0];
      if (userRole !== 'admin') {
        await new AcademicOfferingAccessService(this.pool).assertStudentAssignmentAllowedInTransaction(client, {
          tenantId, studentId, assignmentId: assignment.id, action: 'TURN'
        });
      }
      const verRes = await client.query(
        'SELECT * FROM workshop_versions WHERE tenant_id = $1 AND workshop_id = $2 AND version_number = $3;',
        [tenantId, assignment.workshop_id, sessionRow.workshop_version_number]
      );

      if (verRes.rows.length === 0) {
        throw new SessionNotFoundError('Versión inmutable del taller no encontrada.');
      }

      const versionRow = verRes.rows[0];
      const rawConfig =
        typeof versionRow.config === 'string' ? JSON.parse(versionRow.config) : versionRow.config;

      // Sanitizar fases y regexes para eliminar reglas triviales de longitud (>=20 chars)
      const sanitizedPhases = (rawConfig.phases || []).map((phase: any) => ({
        ...phase,
        items: (phase.items || []).map((item: any) => ({
          ...item,
          question: item.question || item.q || '',
          hints: Array.isArray(item.hints) ? item.hints : [],
          expectedAnswerRegexes: sanitizeItemRegexes(
            item.expectedAnswerRegexes || item.expect || []
          )
        }))
      }));

      const workshopConfig = {
        ...rawConfig,
        competencyIds: Array.isArray(rawConfig.competencyIds) ? rawConfig.competencyIds : ['c1'],
        phases: sanitizedPhases
      };
      const phaseIndex = Number(sessionRow.current_phase_index || 0);
      const itemIndex = Number(sessionRow.current_item_index || 0);
      const currentItem = workshopConfig.phases[phaseIndex]?.items?.[itemIndex];
      if (!currentItem) throw new TutorRuntimeError('TUTOR_CONFIG_INVALID', 'No existe un ítem publicado para el paso actual.', 409);

      if(brokenGraphInput(workshopConfig.phases[phaseIndex],currentItem))
        throw new TutorRuntimeError('GRAPH_UNAVAILABLE','Falta la gráfica requerida. No se consumió un intento.',409);

      // 4. Instanciar entidad de sesión de dominio
      const log =
        typeof sessionRow.log === 'string' ? JSON.parse(sessionRow.log) : sessionRow.log || [];
      const sessionEntity = new LearningSession(
        sessionRow.id,
        sessionRow.tenant_id,
        sessionRow.student_id,
        sessionRow.assignment_id,
        Number(sessionRow.workshop_version_number),
        Number(sessionRow.current_phase_index || 0),
        Number(sessionRow.current_item_index || 0),
        Number(sessionRow.attempts_count || 0),
        Number(sessionRow.hints_count || 0),
        Number(sessionRow.total_attempts || 0),
        Number(sessionRow.total_hints || 0),
        sessionRow.status,
        Number(sessionRow.started_at),
        Number(sessionRow.last_activity_at),
        log,
        Number(sessionRow.version || 1)
      );

      // Registrar mensaje del estudiante en el log
      sessionEntity.addMessage('me', hintOnly ? 'Solicito una pista.' : studentMessage || '');

      // 5. Formulate through the institutional gateway, then apply bounded server decisions.
      if (hintOnly && sessionEntity.hintsCount >= (workshopConfig.maxHints ?? 3)) throw new TutorRuntimeError('HINT_LIMIT_REACHED', 'Ya utilizaste las pistas disponibles. Puedes intentar responder o consultar al docente.', 409);
      const trivial = !hintOnly ? TutorAgent.isTrivialTurn(studentMessage || '') : null;
      let generatedBy = 'deterministic_prefilter';
      let referencedSources: string[] = [], citedSourceIds: string[] = [];
      let turnResult: TutorTurnResult & {mathVerificationResult?: any;mathNormalizationAudit?:any;mathReviewRequired?:boolean};
      let precheckedMath:any;
      let mathResolution:MathVerificationResolution|undefined;
      let mathTraceRun:any;
      let priorAmbiguityCount=0;
      const interactionId=scopedKey?`ws_${scopedKey}`:`ws_${crypto.randomUUID()}`;
      const currentItemId=String(currentItem.id||`phase_${phaseIndex}_item_${itemIndex}`);
      if(!hintOnly&&!trivial) {
        const pending=await client.query(`SELECT 1 FROM evidence_records e WHERE e.tenant_id=$1 AND e.session_id=$2
          AND e.context->>'itemId'=$3 AND e.context->'legacyMathReview'->>'status'='OPEN'
          AND NOT EXISTS (SELECT 1 FROM evidence_records r WHERE r.tenant_id=e.tenant_id AND r.session_id=e.session_id
            AND r.context->'legacyMathReviewResolution'->>'sourceEvidenceId'=e.id) LIMIT 1`,[tenantId,sessionId,currentItemId]);
        if(pending.rowCount) throw new TutorRuntimeError('TEACHER_REVIEW_PENDING','Tu respuesta está pendiente de revisión docente. No se descontarán intentos ni ayudas.',409);
      }
      const acceptedInteraction=await recordStudentInteractionAccepted(this.pool,{tenantId,userId:studentId,role:userRole},
        {interactionId,origin:'WORKSHOP',resourceId:assignment.id});
      if(!hintOnly&&!trivial) {
        const itemId=currentItemId;
        const prepared=await resolveMathVerificationForAnswer({studentResponse:studentMessage,policy:currentItem.mathVerificationPolicy,
          policyInput:currentItem.mathVerificationPolicy,specInput:currentItem.mathVerification,expectedSolution:currentItem.expectedSolution,
          tenantId,userId:studentId,sessionId,itemId,workshopId:assignment.workshop_id,versionNumber:Number(sessionRow.workshop_version_number),
          attemptNumber:sessionEntity.attemptsCount+1},{});
        mathResolution=prepared.resolution;mathTraceRun=prepared.traceRun;
        const resolution=mathResolution;
        if(resolution.spec&&resolution.capability==='READY'&&resolution.verificationMode==='DETERMINISTIC') {
          const prior=await client.query(`SELECT count(*)::int AS count FROM evidence_records e WHERE e.tenant_id=$1 AND e.session_id=$2
            AND e.context->>'itemId'=$3 AND (e.context->'mathNormalizationAudit'->>'candidateStatus'='AMBIGUOUS'
              OR e.context->'mathNormalizationAudit'->>'ambiguitySource'='INPUT_NOTATION')
            AND e.created_at>COALESCE((SELECT max(r.created_at) FROM evidence_records r WHERE r.tenant_id=e.tenant_id AND r.session_id=e.session_id
              AND r.context->'legacyMathReviewResolution'->>'itemId'=$3),0)`,[tenantId,sessionId,itemId]);
          priorAmbiguityCount=Number(prior.rows[0]?.count||0);
          const previous=priorAmbiguityCount?await client.query(`SELECT context->'mathNormalizationAudit' AS audit FROM evidence_records e
            WHERE e.tenant_id=$1 AND e.session_id=$2 AND e.context->>'itemId'=$3 AND e.student_response=$4
              AND (e.context->'mathNormalizationAudit'->>'candidateStatus'='AMBIGUOUS'
                OR e.context->'mathNormalizationAudit'->>'ambiguitySource'='INPUT_NOTATION')
              AND e.created_at>COALESCE((SELECT max(r.created_at) FROM evidence_records r WHERE r.tenant_id=e.tenant_id AND r.session_id=e.session_id
                AND r.context->'legacyMathReviewResolution'->>'itemId'=$3),0)
            ORDER BY e.created_at DESC LIMIT 1`,[tenantId,sessionId,itemId,studentMessage]):null;
          const priorAudit=previous?.rows[0]?.audit;
          const binding={tenantId,sessionId,itemId,workshopId:assignment.workshop_id,versionNumber:Number(sessionRow.workshop_version_number),
            attemptNumber:sessionEntity.attemptsCount+1,response:studentMessage,spec:resolution.spec,policy:currentItem.mathVerificationPolicy};
          if(priorAudit&&isBoundMathAudit(priorAudit,binding)) {
            mathTraceRun?.record({stage:'audit',event:'BOUND_AUDIT_REUSED',data:{sourceTraceId:priorAudit.traceId||null}});
            if(mathTraceRun) await finalizeMathVerificationTrace(mathTraceRun,'SUCCESS');
            precheckedMath={result:priorAudit.result,audit:priorAudit,verificationResponse:priorAudit.verificationResponse,needsReview:true};
          } else precheckedMath=await verifyMathAnswer({studentResponse:studentMessage,resolution,policy:currentItem.mathVerificationPolicy,
            tenantId,userId:studentId,sessionId,itemId,workshopId:assignment.workshop_id,
            versionNumber:Number(sessionRow.workshop_version_number),attemptNumber:sessionEntity.attemptsCount+1,
            usageContext:{workflowId:sessionId,workflowType:'TUTOR_TURN',stage:'ANSWER_VERIFICATION',interactionId:acceptedInteraction?.interactionId,
              licensePeriodId:acceptedInteraction?.licensePeriodId||undefined},traceRun:mathTraceRun});
        }
      }
      if (trivial) {
        sessionEntity.addMessage('ai', trivial);
        turnResult = {agent:'TutorAgent', tutorMessage:trivial, interventionType:'socratic_question', nextAction:'wait_student_reply', observations:['Saludo o confirmación breve; sin llamada LLM.']};
      } else if(isAmbiguousMathAudit(precheckedMath?.audit)) {
        generatedBy=precheckedMath?.audit.ambiguitySource==='INPUT_NOTATION'?'deterministic_math_guard':'math_normalizer';
        turnResult=applyTutorReply(sessionEntity,workshopConfig,{reply:'',action:'socratic_question',answerStatus:'not_attempted',
          sourceIds:[],referencedSources:[],blockedByKnowledge:false,generatedBy:'server'},studentMessage,
          {mathCheck:precheckedMath,priorAmbiguityCount});
      } else {
        const live = await this.runtime.respond({
          tenantId, userId: studentId, sessionId, subjectId: assignment.subject_id,
          workshopId: assignment.workshop_id, versionNumber: Number(sessionRow.workshop_version_number), title: assignment.title,
          offeringId:assignment.offering_id||undefined,
          config: workshopConfig, currentQuestion: currentItem.question,currentScenario:graphCase(workshopConfig,currentItem),
          studentMessage: hintOnly ? 'Solicito una pista para la pregunta actual.' : studentMessage,
          history: sessionEntity.log.slice(0,-1), hintOnly,
          teacherHint: currentItem.hints[sessionEntity.hintsCount], hintsUsed: sessionEntity.hintsCount,
          usageContext:{workflowId:sessionId,workflowType:'TUTOR_TURN',stage:'RESPONSE',interactionId:acceptedInteraction?.interactionId,
            licensePeriodId:acceptedInteraction?.licensePeriodId||undefined}
        });
        generatedBy=live.generatedBy; referencedSources=live.referencedSources; citedSourceIds=live.sourceIds;
        turnResult=await applyTutorReplyWithMathVerification(sessionEntity,workshopConfig,live,studentMessage,{
          tenantId,userId:studentId,sessionId,workshopId:assignment.workshop_id,versionNumber:Number(sessionRow.workshop_version_number),
          itemId:String(currentItem.id||`phase_${phaseIndex}_item_${itemIndex}`),phaseIndex,itemIndex,
          priorAmbiguityCount,
          usageContext:{workflowId:sessionId,workflowType:'TUTOR_TURN',stage:'ANSWER_EVALUATION',interactionId:acceptedInteraction?.interactionId,
            licensePeriodId:acceptedInteraction?.licensePeriodId||undefined}
        },{},precheckedMath,mathResolution,mathTraceRun);
      }

      // 6. Gestionar avance de fase/ítem si la acción fue 'advance_phase'
      let newPhaseIndex = sessionEntity.currentPhaseIndex;
      let newItemIndex = sessionEntity.currentItemIndex;

      if (turnResult.nextAction === 'advance_phase') {
        const currentPhaseObj = workshopConfig.phases[newPhaseIndex];
        const itemsInPhase = (currentPhaseObj?.items || []).length;

        if (newItemIndex + 1 < itemsInPhase) {
          newItemIndex++;
          sessionEntity.resetItemProgress();
        } else if (newPhaseIndex + 1 < workshopConfig.phases.length) {
          newPhaseIndex++;
          newItemIndex = 0;
          sessionEntity.resetItemProgress();
        } else {
          // Completó todas las fases del taller
          sessionEntity.complete();
        }

        sessionEntity.currentPhaseIndex = newPhaseIndex;
        sessionEntity.currentItemIndex = newItemIndex;
      }

      // 7. Persistir actualización de sesión con versión optimista
      await client.query(
        `UPDATE learning_sessions SET
          current_phase_index = $1,
          current_item_index = $2,
          attempts_count = $3,
          hints_count = $4,
          total_attempts = $5,
          total_hints = $6,
          status = $7,
          last_activity_at = $8,
          log = $9,
          version = version + 1
        WHERE tenant_id = $10 AND id = $11;`,
        [
          sessionEntity.currentPhaseIndex,
          sessionEntity.currentItemIndex,
          sessionEntity.attemptsCount,
          sessionEntity.hintsCount,
          sessionEntity.totalAttempts,
          sessionEntity.totalHints,
          sessionEntity.status,
          now,
          JSON.stringify(sessionEntity.log),
          tenantId,
          sessionId
        ]
      );

      // 8. Si se generó candidato a evidencia, persistir y encolar evento outbox
      if (turnResult.evidenceCandidate) {
        const ev = turnResult.evidenceCandidate;
        const evidenceId = `ev_${crypto.randomUUID()}`;
        const compId = ev.competencyId || 'c1';

        // Auto-asegurar competencia para FK
        await client.query(
          `INSERT INTO competencies (id, tenant_id, subject_id, name)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO NOTHING;`,
          [compId, tenantId, assignment.subject_id, compId]
        );

        await client.query(
          `INSERT INTO evidence_records (
            id, tenant_id, session_id, student_id, assignment_id, competency_id,
            activity_phase, student_response, observed_error, help_received,
            tutor_intervention, outcome_after_intervention, attempts_count,
            is_independent, created_at, context
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
          ON CONFLICT (id) DO NOTHING;`,
          [
            evidenceId,
            tenantId,
            sessionId,
            studentId,
            assignment.id,
            compId,
            ev.activityPhase || 'Fase',
            ev.studentMessage || studentMessage,
            null,
            ev.hintsUsed > 0 ? `Pistas: ${ev.hintsUsed}` : 'Sin ayudas',
            turnResult.tutorMessage,
            turnResult.nextAction,
            ev.attempts || 1,
            Boolean(ev.isIndependent),
            now,
            JSON.stringify({phaseIndex,itemIndex,workshopVersionNumber:Number(sessionRow.workshop_version_number),workshopId:assignment.workshop_id,
              itemId:String(currentItem.id||`phase_${phaseIndex}_item_${itemIndex}`),question:currentItem.question,
              expectedSolution:currentItem.expectedSolution || currentItem.mathVerification?.expectedExpression || null,
              mathVerification:currentItem.mathVerification || null, mathVerificationResult:turnResult.mathVerificationResult || null,
              mathNormalizationAudit:turnResult.mathNormalizationAudit||null,
              hintsUsed:ev.hintsUsed,attempts:ev.attempts,sourceIds:citedSourceIds,generatedBy})
          ]
        );

        // Encolar evaluate_evidence en outbox_events
        await client.query(
          `INSERT INTO outbox_events (
            id, tenant_id, event_type, payload, status, created_at
          ) VALUES ($1, $2, 'evaluate_evidence', $3, 'PENDING', $4);`,
          [
            `out_${crypto.randomUUID()}`,
            tenantId,
            JSON.stringify({
              evidenceId,
              sessionId,
              studentId,
              assignmentId: assignment.id,
              competencyId: compId,
              isIndependent: Boolean(ev.isIndependent),
              hintsUsed: ev.hintsUsed || 0,
              attempts: ev.attempts || 1
            }),
            now
          ]
        );
      }
      // Preserve legacy math checks/transcriptions even when this attempt did not
      // produce a gradeable candidate. Final evaluation can then reuse only a
      // hash-bound result; this audit-only row does not enqueue grading.
      if(turnResult.mathNormalizationAudit&&!turnResult.evidenceCandidate) {
        const compId=currentItem.competencyId||workshopConfig.competencyIds?.[0]||'c1';
        await client.query(`INSERT INTO competencies (id,tenant_id,subject_id,name) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING;`,
          [compId,tenantId,assignment.subject_id,compId]);
        await client.query(`INSERT INTO evidence_records (
          id,tenant_id,session_id,student_id,assignment_id,competency_id,activity_phase,student_response,observed_error,
          help_received,tutor_intervention,outcome_after_intervention,attempts_count,is_independent,created_at,context
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,false,$14,$15) ON CONFLICT (id) DO NOTHING;`,[
          `ev_${crypto.randomUUID()}`,tenantId,sessionId,studentId,assignment.id,compId,
          workshopConfig.phases[phaseIndex]?.name||'Fase',studentMessage,
          turnResult.mathVerificationResult?.status==='INCONSISTENT'?'La verificación matemática detectó una inconsistencia.':null,
          sessionEntity.hintsCount>0?`Pistas: ${sessionEntity.hintsCount}`:'Sin ayudas',turnResult.tutorMessage,turnResult.nextAction,
          sessionEntity.attemptsCount,now,JSON.stringify({phaseIndex,itemIndex,workshopVersionNumber:Number(sessionRow.workshop_version_number),
            workshopId:assignment.workshop_id,itemId:String(currentItem.id||`phase_${phaseIndex}_item_${itemIndex}`),question:currentItem.question,
            expectedSolution:currentItem.expectedSolution||currentItem.mathVerification?.expectedExpression||null,
            mathVerification:currentItem.mathVerification||null,mathVerificationResult:turnResult.mathVerificationResult||null,
            mathNormalizationAudit:turnResult.mathNormalizationAudit,hintsUsed:sessionEntity.hintsCount,attempts:sessionEntity.attemptsCount,
            sourceIds:citedSourceIds,generatedBy,...(turnResult.mathReviewRequired?{legacyMathReview:{status:'OPEN',clarificationCount:priorAmbiguityCount+1}}:
            isAmbiguousMathAudit(turnResult.mathNormalizationAudit)?{legacyMathReview:{status:'CLARIFICATION_REQUESTED',clarificationCount:priorAmbiguityCount+1}}:{})})
        ]);
      }
      if (sessionEntity.status === 'COMPLETED') {
        // Final evaluation covers the full session, in addition to the last item event.
        await client.query(
          `INSERT INTO outbox_events (
            id, tenant_id, event_type, payload, status, created_at
          ) VALUES ($1, $2, 'evaluate_evidence', $3, 'PENDING', $4) ON CONFLICT (tenant_id, id) DO NOTHING;`,
          [
            `out_final_${crypto.createHash('sha256').update(`${tenantId}:${sessionId}`).digest('hex').slice(0,40)}`,
            tenantId,
            JSON.stringify({
              sessionId,
              studentId,
              assignmentId: assignment.id
            }),
            now
          ]
        );
      }

      // 9. Construir DTO de respuesta
      const resultDto: SubmitTurnResult = {
        success: true,
        agent: 'TutorAgent',
        sessionId,
        reply: turnResult.tutorMessage,
        interventionType: turnResult.interventionType,
        nextAction: turnResult.nextAction,
        evidenceCandidate: turnResult.evidenceCandidate,
        observations: turnResult.observations,
        referencedSources,
        sourceIds: citedSourceIds,
        generatedBy,
        sessionStats: {
          currentPhaseIndex: sessionEntity.currentPhaseIndex,
          currentItemIndex: sessionEntity.currentItemIndex,
          attemptsCount: sessionEntity.attemptsCount,
          hintsCount: sessionEntity.hintsCount,
          totalAttempts: sessionEntity.totalAttempts,
          totalHints: sessionEntity.totalHints,
          messagesCount: sessionEntity.log.length,
          status: sessionEntity.status
        }
      };

      // 10. Persistir en idempotency_keys si vino la cabecera
      if (scopedKey) {
        const expiresAt = now + 24 * 60 * 60 * 1000; // 24 horas
        await client.query(
          `INSERT INTO idempotency_keys (
            key, tenant_id, response_body, status_code, created_at, expires_at
          ) VALUES ($1, $2, $3, 200, $4, $5)
          ON CONFLICT (tenant_id, key) DO UPDATE SET
            response_body = EXCLUDED.response_body;`,
          [scopedKey, tenantId, JSON.stringify(resultDto), now, expiresAt]
        );
      }

      return resultDto;
    });
  }
}
