import crypto from 'node:crypto';
import type pg from 'pg';
import { resolveItemSupportPlan, AssessmentPolicySchema, resolveAssessmentPolicy, publicSupportPlan, resolveEffectiveResponsePolicy, type AssessmentPolicy, type WorkshopTurnIntent } from '@plataforma/contracts';
import {
  graphIssues,
  assertHelpCycleIntent,
  requestHelpCycle,
  deliverHelpCycle,
  recordHelpCycleAnswer,
  requestReviewAndContinue,
  scoreQuestion,
  scoreQuestionComponents,
  scoreWorkshop,
  canonicalAuthoringJson,
  permittedHelpCycleIntents,
  type HelpCycleState
} from '@plataforma/domain';
import { withTenant } from '../../db/tenant-context.js';
import { PgAssessmentPolicyRepository } from '../../infrastructure/pg/assessment-policy.repo.js';
import { createTutorRuntime, type TutorRuntime, TutorRuntimeError } from '../tutor-runtime.js';
import { verifyWorkshopAnswer, type WorkshopAnswerVerifierPorts } from '../workshop-answer-verifier.js';
import { assertSafeHelp } from '../question-workshop-turn.js';
import { AuthoringDraftService, type DraftActor } from './draft-service.js';
import { processQuestionResponse, generateQuestionHelp, clarificationReply } from '../question-pedagogy.js';
import { itemResponseFormat } from '../workshop-item-assessment.js';
import { recoverPreviewAudit, previewLearningContent } from './preview-recovery.js';
import { initialPedagogicalWelcomeLog } from '@plataforma/domain';
import { resolvePriorItemLearningContext } from '../workshop-learning-context.js';

const DEFAULT_PREVIEW_POLICY: AssessmentPolicy = {
  schemaVersion: 1,
  kind: 'QUESTION_HELP_V1',
  helpFactorsBps: [10000, 8000, 6000, 4000],
  scaleMax: 5,
  decimals: 1,
  rounding: 'HALF_UP',
  allowAutomaticEvaluation: false,
  allowAutomaticPublication: false,
  minConfidence: 75,
  delegation: {
    helpFactors: true,
    minFactorBps: 2000,
    maxFactorBps: 9000,
    minConfidence: true
  }
};

const TERMINAL_STATUSES = new Set(['CORRECT', 'INCORRECT_EXHAUSTED', 'REVIEW_REQUIRED','CLOSED_ASSESSED']);
const MAX_PREVIEW_TURNS = 150;

export interface PreviewItemRecord extends HelpCycleState {
  itemId: string;
  phaseIndex: number;
  itemIndex: number;
  maxPoints: number;
  config: any;
  points: string | null;
  verification: any;
  deliveredHelps: Record<number, string>;
  deliveredHintIds?:string[];
  responses: string[];
  responseAssessments:Array<{cycleIndex:number;verification:any}>;
  helpTargets:Array<{cycleIndex:number;helpLevel:number;componentIds:string[]}>;
  closureReason?:string;
}

export interface PreviewSessionState {
  id: string;
  tenantId: string;
  teacherId: string;
  draftId: string;
  draftRevision: number;
  subjectId: string;
  title: string;
  configHash: string;
  config: any;
  policy: AssessmentPolicy;
  currentPhaseIndex: number;
  currentItemIndex: number;
  status: 'ACTIVE' | 'COMPLETED' | 'INVALIDATED';
  version: number;
  totalAttempts: number;
  totalHints: number;
  items: PreviewItemRecord[];
  log: Array<{ role: string; text: string; timestamp: number; messageType?:string; assessmentStatus?:string; itemId?:string; phaseIndex?:number; itemIndex?:number }>;
  usage: {
    turnsExecuted: number;
    maxTurns: number;
    providerCalls: number;
    estimatedTokens: number;
    measurement: 'ESTIMATE_ONLY';
  };
  createdAt: number;
  updatedAt: number;
  assessmentUpdatedFrom?:number;
}

const previewStore = new Map<string, PreviewSessionState>();
const previewLocks = new Map<string,Promise<unknown>>();

function conflict(code: string, message: string): TutorRuntimeError {
  return new TutorRuntimeError(code, message, 409);
}

export class AuthoringPreviewService {
  private readonly draftService: AuthoringDraftService;
  private readonly runtime: TutorRuntime;

  constructor(
    private readonly pool: pg.Pool,
    runtime?: TutorRuntime,
    private readonly verifierPorts: WorkshopAnswerVerifierPorts = {}
  ) {
    this.draftService = new AuthoringDraftService(pool);
    this.runtime = runtime || createTutorRuntime(pool);
  }

  async startPreview(actor: DraftActor, draftId: string, expectedRevision?: number,
    options:{purpose?:'INTERACTIVE'|'QA';recovery?:{previewId:string;audits:any[]}}={}) {
    const draft = await this.draftService.get(actor, draftId);
    if(draft.config.responsePolicy?.version===2&&draft.config.phases?.some((phase:any)=>phase.items?.some((item:any)=>!item.assessmentSpec)))
      throw new TutorRuntimeError('ITEM_ASSESSMENT_SPEC_REQUIRED','El borrador está guardado. Completa los requisitos por pregunta antes de probar la evaluación adaptativa.',422);
    if (expectedRevision !== undefined && Number(draft.revision) !== Number(expectedRevision)) {
      throw conflict('DRAFT_REVISION_CONFLICT', 'La revisión del borrador cambió; guarda o recarga antes de iniciar la vista previa.');
    }

    const policySnapshot = await withTenant(this.pool, actor.tenantId, (client) =>
      PgAssessmentPolicyRepository.latest(client, actor.tenantId)
    );
    const rawConfig = structuredClone(draft.config || {});
    const effectiveSnapshot = resolveAssessmentPolicy(policySnapshot || {
      id: 'ap_preview_default', revision: 1, policy: DEFAULT_PREVIEW_POLICY
    }, rawConfig.assessmentPolicyOverride);
    const policy = AssessmentPolicySchema.parse(effectiveSnapshot.policy);
    rawConfig.scoringPolicy = 'QUESTION_HELP_V1';
    rawConfig.assessmentPolicySnapshot = effectiveSnapshot;

    const phases = Array.isArray(rawConfig.phases) ? rawConfig.phases : [];
    const items: PreviewItemRecord[] = [];
    for (let pi = 0; pi < phases.length; pi++) {
      const ph = phases[pi];
      const phItems = Array.isArray(ph?.items) ? ph.items : [];
      for (let ii = 0; ii < phItems.length; ii++) {
        const it = phItems[ii];
        const itemId = it.id || `prv_item_${pi}_${ii}`;
        if(rawConfig.schemaVersion===2 && (typeof it.maxPoints!=='number'||!Number.isFinite(it.maxPoints)||it.maxPoints<=0||it.maxPoints>1000000||Math.abs(it.maxPoints*10000-Math.round(it.maxPoints*10000))>0.000001)) {
          throw new TutorRuntimeError('PREVIEW_INVALID_POINTS','Configura los puntos positivos de cada pregunta con hasta cuatro decimales.',422);
        }
        const maxPoints = Number(it.maxPoints) > 0 ? Number(it.maxPoints) : 10;
        const normalizedItem = {
          ...it,
          id: itemId,
          question: it.question || it.q || it.prompt || `Pregunta ${ii + 1}`,
          maxPoints,
          curriculum: it.curriculum || {
            competencyIds: Array.isArray(rawConfig.competencyIds) ? rawConfig.competencyIds
              : Array.isArray(rawConfig.compIds) ? rawConfig.compIds : [],
            learningObjectiveIds: Array.isArray(rawConfig.learningObjectiveIds) ? rawConfig.learningObjectiveIds : [],
            conceptIds: Array.isArray(rawConfig.conceptIds) ? rawConfig.conceptIds : [],
            criterionIds: [(rawConfig.rubricCriteria?.[0]?.id)].filter((id): id is string => typeof id === 'string' && Boolean(id.trim()))
          }
        };
        const resource=resolveItemSupportPlan(ph,it);
        if(resource?.graph){
          const issue=graphIssues(it,resource.graph,resource)[0];
          if(issue)throw new TutorRuntimeError('PREVIEW_GRAPH_CONFLICT',issue.reason,422);
        }
        const supportPlan=publicSupportPlan(ph,it);
        if(supportPlan)normalizedItem.visualSupportPlan=supportPlan;
        else delete normalizedItem.visualSupportPlan;
        items.push({
          itemId,
          phaseIndex: pi,
          itemIndex: ii,
          status: 'AWAITING_INITIAL_RESPONSE',
          cycleIndex: 0,
          highestDeliveredLevel: 0,
          revision: 1,
          maxPoints,
          config: normalizedItem,
          points: null,
          verification: null,
          deliveredHelps: {},deliveredHintIds:[],
          responses: [],responseAssessments:[],helpTargets:[]
        });
      }
    }

    if (!items.length) {
      throw new TutorRuntimeError('PREVIEW_EMPTY_ITEMS', 'El borrador debe tener al menos una fase y una pregunta para iniciar la vista previa.', 422);
    }

    const hasEffectiveResponsePolicy=items.some(item=>Boolean(resolveEffectiveResponsePolicy(rawConfig,item.config)));

    const configHash = crypto.createHash('sha256').update(canonicalAuthoringJson(rawConfig)).digest('hex');
    const now = Date.now();
    const previewId = `prv_${crypto.randomUUID()}`;

    const session: PreviewSessionState = {
      id: previewId,
      tenantId: actor.tenantId,
      teacherId: actor.userId,
      draftId: draft.id,
      draftRevision: Number(draft.revision),
      subjectId: draft.subjectId,
      title: draft.title || rawConfig.title || 'Taller en Vista Previa',
      configHash,
      config: rawConfig,
      policy,
      currentPhaseIndex: items[0].phaseIndex,
      currentItemIndex: items[0].itemIndex,
      status: 'ACTIVE',
      version: 1,
      totalAttempts: 0,
      totalHints: 0,
      items,
      log: initialPedagogicalWelcomeLog(rawConfig,draft.title||rawConfig.title||'Taller',now),
      usage: {
        turnsExecuted: 0,
        maxTurns: hasEffectiveResponsePolicy?Math.min(300,items.reduce((sum,item)=>{const rp=resolveEffectiveResponsePolicy(rawConfig,item.config)?.policy;return sum+(rp?.maxAttemptsPerItem??8)+(rp?.maxHelpDeliveries??3)+3},0)):MAX_PREVIEW_TURNS,
        providerCalls: 0,
        estimatedTokens: 0,
        measurement: 'ESTIMATE_ONLY'
      },
      createdAt: now,
      updatedAt: now
    };

    if(options.recovery)recoverPreviewAudit(session,options.recovery.previewId,options.recovery.audits);
    await withTenant(this.pool,actor.tenantId,client=>client.query(`INSERT INTO authoring_preview_sessions
      (tenant_id,id,teacher_id,draft_id,purpose,version,state,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
      [actor.tenantId,session.id,actor.userId,draftId,options.purpose||'INTERACTIVE',session.version,JSON.stringify(session),session.createdAt,session.updatedAt]));
    return this.formatPublicPreview(session);
  }

  async resume(actor:DraftActor,draftId:string,previewId?:string) {
    const draft=await this.draftService.get(actor,draftId);
    return withTenant(this.pool,actor.tenantId,async client=>{
      const row=(await client.query(`SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND draft_id=$2
        AND teacher_id=$3 AND purpose='INTERACTIVE' AND ($4::text IS NULL OR id=$4) ORDER BY updated_at DESC LIMIT 1`,
        [actor.tenantId,draftId,actor.userId,previewId||null])).rows[0];
      return row?{...this.formatPublicPreview(row.state),draftOutdated:Number(row.state.draftRevision)!==Number(draft.revision),currentDraftRevision:Number(draft.revision)}:null;
    });
  }

  /** Internal migration operation, not an HTTP endpoint. Existing answers, points and help ledger remain immutable. */
  async adoptAssessmentRevision(actor:DraftActor,previewId:string) {
    return withTenant(this.pool,actor.tenantId,async client=>{
      const row=(await client.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2 AND teacher_id=$3 FOR UPDATE',
        [actor.tenantId,previewId,actor.userId])).rows[0];
      if(!row)throw new TutorRuntimeError('PREVIEW_NOT_FOUND','Sesión de vista previa no encontrada.',404);
      const session:PreviewSessionState=row.state;
      const draft=await this.draftService.get(actor,session.draftId);
      if(previewLearningContent(session.config)!==previewLearningContent(draft.config))throw conflict('PREVIEW_CONTENT_CHANGED','Cambió el contenido del taller; se conserva la prueba anterior.');
      session.config={...structuredClone(draft.config),scoringPolicy:session.config.scoringPolicy,assessmentPolicySnapshot:session.config.assessmentPolicySnapshot};
      const byId=new Map<string,any>((session.config.phases||[]).flatMap((phase:any)=>(phase.items||[]).map((item:any)=>[String(item.id),{item,phase}] as [string,any])));
      for(const item of session.items){const row=byId.get(item.itemId);if(!row)throw conflict('PREVIEW_ITEM_MISSING','No se encuentra el ítem asociado a esta prueba.');const cfg=row.item;item.config={...item.config,assessmentSpec:cfg.assessmentSpec,hints:cfg.hints,visual:cfg.visual,visualSupport:cfg.visualSupport,visualSupportPlan:publicSupportPlan(row.phase,cfg)};}
      session.assessmentUpdatedFrom=session.draftRevision;
      session.draftRevision=Number(draft.revision);session.configHash=crypto.createHash('sha256').update(canonicalAuthoringJson(session.config)).digest('hex');
      session.version++;session.updatedAt=Date.now();
      await client.query('UPDATE authoring_preview_sessions SET state=$3,version=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2',
        [actor.tenantId,previewId,JSON.stringify(session),session.version,session.updatedAt]);
      return this.formatPublicPreview(session);
    });
  }

  async executeTurn(actor:DraftActor,previewId:string,command:{intent:WorkshopTurnIntent;itemId:string;expectedRevision:number;studentMessage?:string;unableToAnswer?:boolean;requestId?:string}) {
    const key=`${actor.tenantId}:${previewId}`;
    const previous=previewLocks.get(key)||Promise.resolve();
    const execution=previous.catch(()=>{}).then(()=>withTenant(this.pool,actor.tenantId,async client=>{
      const requestId=command.requestId;
      if(requestId!==undefined&&(typeof requestId!=='string'||!requestId.trim()||requestId.length>128))throw new TutorRuntimeError('INVALID_REQUEST_ID','Identificador de envío inválido.',400);
      const hash=crypto.createHash('sha256').update(JSON.stringify(command)).digest('hex');
      // Row lock serializes requests across processes; state, audit and replay commit together.
      const stored=(await client.query('SELECT state FROM authoring_preview_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE',[actor.tenantId,previewId])).rows[0];
      if(!stored||(stored.state.teacherId!==actor.userId&&actor.role!=='admin'&&!actor.isSuperAdmin))throw new TutorRuntimeError('PREVIEW_NOT_FOUND','Sesión de vista previa no encontrada.',404);
      const replay=requestId?(await client.query('SELECT * FROM authoring_preview_requests WHERE tenant_id=$1 AND preview_id=$2 AND request_id=$3',[actor.tenantId,previewId,requestId])).rows[0]:undefined;
      if(replay){if(replay.request_hash!==hash||replay.actor_id!==actor.userId)throw conflict('IDEMPOTENCY_KEY_REUSED','Este envío ya corresponde a otra operación.');return replay.result;}
      previewStore.set(key,stored.state);
      try{
        const result=JSON.parse(JSON.stringify(await this.executeTurnLocked(actor,previewId,command)));
        const current=previewStore.get(key)!;
        if(current.config.responsePolicy?.version===2){
          const item=current.items.find(i=>i.itemId===command.itemId)!;
            await client.query('DELETE FROM authoring_preview_audits WHERE tenant_id=$1 AND expires_at<$2',[actor.tenantId,Date.now()]);
            await client.query(`INSERT INTO authoring_preview_audits(tenant_id,id,teacher_id,draft_id,draft_revision,item_id,request_key,payload,created_at,expires_at)
              VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,[actor.tenantId,`audit_${crypto.randomUUID()}`,actor.userId,current.draftId,current.draftRevision,item.itemId,
              crypto.createHash('sha256').update(`${key}:${requestId||crypto.randomUUID()}`).digest('hex'),
              JSON.stringify({previewId,intent:command.intent,answer:command.studentMessage,verification:item.verification,cycleIndex:item.cycleIndex,
                highestDeliveredLevel:item.highestDeliveredLevel,attempts:item.responses.length,reply:result.reply,status:item.status,qualityReview:result.qualityReview,hintSelection:result.hintSelection}),Date.now(),Date.now()+7*86400000]);
        }
        await client.query('UPDATE authoring_preview_sessions SET state=$3,version=$4,updated_at=$5 WHERE tenant_id=$1 AND id=$2',
          [actor.tenantId,previewId,JSON.stringify(current),current.version,current.updatedAt]);
        if(requestId)await client.query('INSERT INTO authoring_preview_requests(tenant_id,preview_id,request_id,actor_id,request_hash,result) VALUES($1,$2,$3,$4,$5,$6)',
          [actor.tenantId,previewId,requestId,actor.userId,hash,JSON.stringify(result)]);
        return result;
      }finally{previewStore.delete(key);}
    }));
    previewLocks.set(key,execution);
    try{return await execution;}finally{if(previewLocks.get(key)===execution)previewLocks.delete(key);}
  }

  async diagnostics(actor:DraftActor,draftId:string) {
    await this.draftService.get(actor,draftId);
    return withTenant(this.pool,actor.tenantId,async client=>(await client.query(`SELECT draft_revision,item_id,payload,created_at FROM authoring_preview_audits
      WHERE tenant_id=$1 AND draft_id=$2 AND expires_at>$3 AND (teacher_id=$4 OR $5) ORDER BY created_at DESC LIMIT 100`,
      [actor.tenantId,draftId,Date.now(),actor.userId,actor.role==='admin'||actor.isSuperAdmin===true])).rows);
  }

  private async executeTurnLocked(
    actor: DraftActor,
    previewId: string,
    command: {
      intent: WorkshopTurnIntent;
      itemId: string;
      expectedRevision: number;
      studentMessage?: string;
      unableToAnswer?: boolean;
    }
  ) {
    const session = previewStore.get(`${actor.tenantId}:${previewId}`);
    if (!session || (session.teacherId !== actor.userId && actor.role !== 'admin' && !actor.isSuperAdmin)) {
      throw new TutorRuntimeError('PREVIEW_NOT_FOUND', 'Sesión de vista previa no encontrada.', 404);
    }

    // Verificar que el borrador no haya sido editado desde que se inició la vista previa
    const latestDraft = await this.draftService.get(actor, session.draftId);
    if (Number(latestDraft.revision) !== session.draftRevision) {
      throw conflict(
        'PREVIEW_INVALIDATED_BY_DRAFT_EDIT',
        'El borrador fue modificado; la vista previa anterior quedó invalidada. Inicia una nueva vista previa con la revisión actual.'
      );
    }

    if (session.status !== 'ACTIVE') {
      throw conflict('SESSION_CLOSED', 'La vista previa ya finalizó o fue invalidada.');
    }

    if (session.usage.turnsExecuted >= session.usage.maxTurns) {
      throw new TutorRuntimeError('PREVIEW_TURN_LIMIT_EXCEEDED', 'Se alcanzó el límite de turnos de esta vista previa.', 429);
    }

    const current = session.items.find(
      (row) => row.phaseIndex === session.currentPhaseIndex && row.itemIndex === session.currentItemIndex
    );
    if (!current || current.itemId !== command.itemId) {
      throw conflict('ITEM_NOT_CURRENT', 'El ítem ya no es el vigente en la vista previa.');
    }
    if (Number(current.revision) !== Number(command.expectedRevision)) {
      throw conflict('ITEM_REVISION_CONFLICT', 'El ítem cambió de revisión en la vista previa.');
    }

    const item = current.config;
    const priorItemContext=resolvePriorItemLearningContext(session.config,item.id,session.items.flatMap(row=>row.responses.map(response=>({itemId:row.itemId,response:String(response)}))));
    const responseCount = current.responses.length;
    const responsePolicy=resolveEffectiveResponsePolicy(session.config,item)?.policy;
    const continuation=responsePolicy&&responsePolicy.afterHelpLimit!=='KEEP_REVISING'?{
      attempts:responseCount,maxAttempts:responsePolicy.maxAttemptsPerItem??8,maxHelpDeliveries:responsePolicy.maxHelpDeliveries??3}:undefined;
    let state: HelpCycleState = {
      status: current.status,
      cycleIndex: current.cycleIndex,
      highestDeliveredLevel: current.highestDeliveredLevel,
      revision: current.revision
    };

    let reply = '';
    let interventionType = 'socratic_question';
    let generatedBy = 'server';
    let sources: string[] = [];
    let sourceTitles: string[] = [];
    let verification = current.verification;
    let qualityReview:any;
    let changed = false;
    let attemptsAdded = 0;
    let hintsAdded = 0;
    const now = Date.now();
    const intent = command.intent;
    const studentMessage = command.studentMessage || '';

    try {
      if (intent === 'REQUEST_HELP' && state.status === 'AWAITING_ASSISTED_RESPONSE') {
        const prior = current.deliveredHelps[state.cycleIndex];
        if (!prior) {
          throw conflict('HELP_LEDGER_INCONSISTENT', 'No se encontró la ayuda entregada en este ciclo.');
        }
        reply = prior;
        interventionType = 'gradual_hint';
        generatedBy = 'persisted_help';
      } else {
        assertHelpCycleIntent(state, intent,continuation);
        if (intent === 'REQUEST_HELP') {
          const requested = requestHelpCycle(state);
          const nextCycle = (state.cycleIndex + 1) as 1 | 2 | 3;
          const live = await generateQuestionHelp(this.runtime,{
            pool:this.pool,item,state,verification,previousResponses:current.responses,deliveredHelps:Object.values(current.deliveredHelps),deliveredHintIds:current.deliveredHintIds||[],attempts:responseCount,
            tenantId: session.tenantId,
            userId: actor.userId,
            sessionId: session.id,
            subjectId: session.subjectId,
            workshopId: session.draftId,
            versionNumber: session.draftRevision,
            title: session.title,
            config: session.config,
            studentMessage: 'Solicito orientación para la pregunta actual.',
            legacyHistory: session.log as any,
          priorItemContext,
            usageContext: { workflowId: session.id, workflowType: 'AUTHORING_PREVIEW', stage: 'PREVIEW_HINT' },
            hintsUsed: state.cycleIndex
          });
          if (live.blockedByKnowledge) {
            throw conflict('KNOWLEDGE_COVERAGE_REQUIRED', live.reply);
          }
          assertSafeHelp(live.reply, item);
          const helpLevel = (live.hintSelection?.level??item.helpLevels?.[state.cycleIndex] ?? nextCycle) as 1 | 2 | 3;
          const delivered = deliverHelpCycle(requested, helpLevel);
          current.deliveredHelps[nextCycle] = live.reply;
          if(live.hintSelection?.hintId)current.deliveredHintIds=[...new Set([...(current.deliveredHintIds||[]),live.hintSelection.hintId])];
          current.helpTargets=[...(current.helpTargets||[]),{cycleIndex:nextCycle,helpLevel,componentIds:live.hintSelection?.targetComponentIds||[]}];
          state = delivered;
          changed = true;
          hintsAdded = 1;
          reply = live.reply;
          interventionType = 'gradual_hint';
          generatedBy = live.generatedBy;
          qualityReview=live.qualityReview;
          sources = live.sourceIds;
          sourceTitles = live.referencedSources;
          if (live.generatedBy === 'llm' || live.providerCallMade) {
            session.usage.providerCalls += 1;
            session.usage.estimatedTokens += 250;
          }
        } else if (intent === 'SUBMIT_ANSWER') {
          if (!studentMessage.trim() && !command.unableToAnswer) {
            throw new TutorRuntimeError('ANSWER_REQUIRED', 'Escribe tu respuesta o indica que no puedes resolverlo.', 400);
          }
          const evaluated = await processQuestionResponse(
                {
                  state,unableToAnswer:command.unableToAnswer,previousResponses:current.responses,previousAssessments:current.responseAssessments||[],helpTargets:current.helpTargets||[],
                  previousDiagnosis:verification?.diagnosis,previousVerification:verification,deliveredHelps:Object.values(current.deliveredHelps),
                  phaseContext:session.config.phases[current.phaseIndex],
                  priorItemContext,
                  pool: this.pool,
                  tenantId: session.tenantId,
                  userId: actor.userId,
                  sessionId: session.id,
                  subjectId: session.subjectId,
                  workshopId: session.draftId,
                  versionNumber: session.draftRevision,
                  title: session.title,
                  config: session.config,
                  item,
                  studentMessage,
                  hintsUsed: state.highestDeliveredLevel,
                  attempts: responseCount + 1,
                  usageContext: { workflowId: session.id, workflowType: 'AUTHORING_PREVIEW', stage: 'PREVIEW_ANSWER_VERIFICATION' }
                },
                this.verifierPorts
              );

          const {verdict}=evaluated;
          state=evaluated.state;verification=evaluated.verification;
          const componentSpec=item.assessmentSpec?.version===4?item.assessmentSpec:undefined;
          if(componentSpec&&state.status==='INCORRECT_EXHAUSTED')state={...state,status:'AWAITING_REVISION'};
          const policy=resolveEffectiveResponsePolicy(session.config,item)?.policy;
          if(componentSpec&&policy&&responseCount+1>=(policy.maxAttemptsPerItem??8)
            &&['CORRECT','PARTIAL','INCORRECT'].includes(verdict.status)&&verdict.confidence>=Math.max(session.config.minConfidence??75,session.policy.minConfidence))
            state={...state,status:'CLOSED_ASSESSED'};
          delete session.assessmentUpdatedFrom;
          const recordedResponse = command.unableToAnswer
            ? studentMessage || 'Declaro que no puedo resolver este ítem.'
            : studentMessage;
          current.responses.push(recordedResponse);
          if(componentSpec){
            const componentResult=scoreQuestionComponents({spec:componentSpec,maxPoints:String(current.maxPoints),policy:session.policy,
              responses:[...(current.responseAssessments||[]),{cycleIndex:state.cycleIndex,verification}],helps:current.helpTargets||[],provisional:state.status!=='CORRECT'&&state.status!=='CLOSED_ASSESSED'});
            verification={...verification,componentScoring:componentResult};
            current.responseAssessments=[...(current.responseAssessments||[]),{cycleIndex:state.cycleIndex,verification}];
          }else current.responseAssessments=[...(current.responseAssessments||[]),{cycleIndex:state.cycleIndex,verification}];
          reply = evaluated.reply;
          if(componentSpec&&state.status==='CLOSED_ASSESSED'&&verdict.status!=='CORRECT')
            reply='Cerramos esta pregunta con la evidencia que quedó confirmada. El puntaje conserva los componentes logrados y aplica las ayudas únicamente donde se entregaron.';

          changed = true;
          attemptsAdded = 1;
          generatedBy = verdict.generatedBy;
          if (verdict.generatedBy === 'llm') {
            session.usage.providerCalls += 1;
            session.usage.estimatedTokens += 300;
          }
          interventionType=evaluated.interventionType;
        } else if(intent==='REQUEST_REVIEW_AND_CONTINUE') {
          state=requestReviewAndContinue(state,continuation!);
          const componentSpec=item.assessmentSpec?.version===4?item.assessmentSpec:undefined;
          let componentAssessed=false;
          if(componentSpec&&verification?.diagnosis&&Number(verification.confidence)>=Math.max(session.config.minConfidence??75,session.policy.minConfidence)
            &&!['NEEDS_CLARIFICATION','REVIEW_REQUIRED'].includes(verification.status)){
            state={...state,status:'CLOSED_ASSESSED'};
            if(verification.componentScoring)verification={...verification,componentScoring:{...verification.componentScoring,provisional:false}};
            verification={...verification,closureReason:'LEARNER_CLOSED_PARTIAL_ASSESSMENT'};
            reply='La pregunta queda calificada con el avance confirmado por componente. Puedes seguir con la siguiente; conservamos tus respuestas y la evidencia.';
            componentAssessed=true;
          }
          current.closureReason=componentAssessed?'LEARNER_CLOSED_PARTIAL_ASSESSMENT':'LEARNER_REQUEST_AFTER_HELP_LIMIT';
          if(!componentAssessed)reply='Conservamos tus respuestas y avances. Esta pregunta queda pendiente de revisión docente; puedes continuar con la siguiente.';
          interventionType='review_and_continue';
          changed=true;
        } else {
          reply = intent === 'CLARIFY_STATEMENT' ? clarificationReply(item) : 'Puedes enviar tu respuesta o solicitar la ayuda disponible.';
          interventionType = intent === 'CLARIFY_STATEMENT' ? 'clarification' : 'acknowledgement';
        }
      }
    } catch (error: any) {
      if (error?.code === 'HELP_CYCLE_CONFLICT') {
        throw conflict(error.code, error.message);
      }
      throw error;
    }

    if (changed) {
      const score = current.config.assessmentSpec?.version===4&&verification?.componentScoring
        ?scoreQuestion({itemId:current.itemId,maxPoints:current.maxPoints,...state,assessedPoints:verification.componentScoring.exactScore,componentScoringVersion:1},session.policy)
        :scoreQuestion({itemId:current.itemId,maxPoints:current.maxPoints,...state},session.policy);
      current.status = state.status;
      current.cycleIndex = state.cycleIndex;
      current.highestDeliveredLevel = state.highestDeliveredLevel;
      current.revision = state.revision;
      current.points = score.exactPoints;
      current.verification = verification;
    }

    const next = TERMINAL_STATUSES.has(state.status)
      ? session.items.find((row) => !TERMINAL_STATUSES.has(row.status))
      : current;
    const completed = !next;
    if (generatedBy !== 'persisted_help') {
      const messageType=command.intent==='SUBMIT_ANSWER'||command.intent==='REQUEST_REVIEW_AND_CONTINUE'?'FEEDBACK':
        command.intent==='REQUEST_HELP'?'HINT':command.intent==='CLARIFY_STATEMENT'?'CLARIFICATION':'ACKNOWLEDGEMENT';
      const rawStatus=verification?.status;
      const assessmentStatus=['CORRECT','PARTIAL','INCORRECT','NEEDS_CLARIFICATION','REVIEW_REQUIRED'].includes(String(rawStatus))?String(rawStatus):
        command.intent==='REQUEST_REVIEW_AND_CONTINUE'?(state.status==='CLOSED_ASSESSED'?'CLOSED_ASSESSED':'REVIEW_REQUIRED'):undefined;
      session.log.push(
        { role: 'me', text: studentMessage || intent, timestamp: now,messageType:'STUDENT_RESPONSE',itemId:current.itemId,phaseIndex:current.phaseIndex,itemIndex:current.itemIndex },
        { role: 'ai', text: reply, timestamp: now + 1,messageType,itemId:current.itemId,phaseIndex:current.phaseIndex,itemIndex:current.itemIndex,
          ...(assessmentStatus?{assessmentStatus}:{}) }
      );
    }

    session.currentPhaseIndex = next?.phaseIndex ?? session.currentPhaseIndex;
    session.currentItemIndex = next?.itemIndex ?? session.currentItemIndex;
    session.status = completed ? 'COMPLETED' : 'ACTIVE';
    session.version += 1;
    session.totalAttempts += attemptsAdded;
    session.totalHints += hintsAdded;
    session.usage.turnsExecuted += 1;
    session.updatedAt = now;

    const publicView = this.formatPublicPreview(session);
    return {
      success: true,
      agent: 'TutorAgent' as const,
      sessionId: session.id,
      reply,
      interventionType,
      nextAction: TERMINAL_STATUSES.has(state.status) ? 'advance_phase' : 'wait_student_reply',
      generatedBy,
      ...(qualityReview?{qualityReview}:{}),
      referencedSources: sourceTitles,
      sourceIds: sources,
      ...publicView,
      sessionStats: {
        currentPhaseIndex: session.currentPhaseIndex,
        currentItemIndex: session.currentItemIndex,
        attemptsCount: next?.itemId === current.itemId ? current.responses.length : 0,
        hintsCount: next?.cycleIndex ?? state.cycleIndex,
        totalAttempts: session.totalAttempts,
        totalHints: session.totalHints,
        messagesCount: session.log.length,
        status: session.status
      }
    };
  }

  private formatPublicPreview(session: PreviewSessionState) {
    const workshopScore = scoreWorkshop({
      items: session.items.map((it) => ({ itemId: it.itemId, maxPoints: it.maxPoints })),
      results: session.items.map((it) => ({
        itemId: it.itemId,
        status: it.status,
        cycleIndex: it.cycleIndex,
        highestDeliveredLevel: it.highestDeliveredLevel,
        ...(it.config.assessmentSpec?.version===4&&it.verification?.componentScoring?{assessedPoints:it.verification.componentScoring.exactScore,componentScoringVersion:1 as const}:{})
      })),
      policy: session.policy
    });

    const current = session.items.find(
      (row) => row.phaseIndex === session.currentPhaseIndex && row.itemIndex === session.currentItemIndex
    ) || session.items[session.items.length - 1];

    return {
      previewId: session.id,
      origin: 'SERVER_PREVIEW_SANDBOX' as const,
      scoringPolicy: 'QUESTION_HELP_V1' as const,
      draftId: session.draftId,
      draftRevision: session.draftRevision,
      status: session.status,
      conversation:session.log.map(entry=>({...entry})),
      totals:{attempts:session.totalAttempts,hints:session.totalHints},
      lastResponse:current.responses.at(-1)||'',
      ...(session.assessmentUpdatedFrom?{assessmentUpdateNotice:'Actualizamos las reglas de evaluación. Conservamos tus respuestas, puntos y ayudas. Puedes reenviar tu respuesta guardada para evaluarla con las reglas actuales.'}:{}),
      currentItem: {
        ...(current.config.assessmentSpec?.responseFormat?{responseFormat:itemResponseFormat(current.config.assessmentSpec)}:{}),
        ...(current.config.visualSupportPlan?{supportPlan:current.config.visualSupportPlan}:{}),
        diagnosis:current.verification?.diagnosis||null,
        ...(current.verification?.componentScoring?{componentScoring:{provisional:Boolean(current.verification.componentScoring.provisional),score:current.verification.componentScoring.exactScore,
          components:current.verification.componentScoring.components.map((component:any)=>({componentId:component.componentId,label:component.label,criterionId:component.criterionId,
            competencyIds:component.competencyIds||[],learningObjectiveIds:component.learningObjectiveIds||[],conceptIds:component.conceptIds||[],curriculumCriterionIds:component.curriculumCriterionIds||[],weightBps:component.weightBps,
            achievementBps:component.achievementBps,earnedPoints:component.earnedPoints,maxPoints:component.maxPoints,helpFactorBps:component.helpFactorBps,status:component.status}))}}:{}),
        itemId: current.itemId,
        phaseIndex: current.phaseIndex,
        itemIndex: current.itemIndex,
        question: current.config.question,
        ...(typeof current.config.scenario==='string'&&current.config.scenario.trim()?{scenario:current.config.scenario}:{}),
        ...(resolveEffectiveResponsePolicy(session.config,current.config)?.source?{responsePolicySource:resolveEffectiveResponsePolicy(session.config,current.config)!.source}:{}),
        status: current.status,
        attemptsCount:current.responses.length,
        ...(resolveEffectiveResponsePolicy(session.config,current.config)?{maxAttemptsPerItem:resolveEffectiveResponsePolicy(session.config,current.config)!.policy.maxAttemptsPerItem??8,maxHelpDeliveries:resolveEffectiveResponsePolicy(session.config,current.config)!.policy.maxHelpDeliveries??3}:{}),
        ...(current.closureReason?{closureReason:current.closureReason}:{}),
        cycleIndex: current.cycleIndex,
        highestDeliveredLevel: current.highestDeliveredLevel,
        revision: current.revision,
        maxPoints: current.maxPoints,
        points: current.points === null ? null : Number(current.points),
        exactPoints: current.points
      },
      itemResults: session.items.map((it) => ({
        diagnosis:it.verification?.diagnosis||null,
        itemId: it.itemId,
        phaseIndex: it.phaseIndex,
        itemIndex: it.itemIndex,
        status: it.status,
        attemptsCount:it.responses.length,
        ...(resolveEffectiveResponsePolicy(session.config,it.config)?{maxAttemptsPerItem:resolveEffectiveResponsePolicy(session.config,it.config)!.policy.maxAttemptsPerItem??8,maxHelpDeliveries:resolveEffectiveResponsePolicy(session.config,it.config)!.policy.maxHelpDeliveries??3}:{}),
        ...(it.closureReason?{closureReason:it.closureReason}:{}),
        cycleIndex: it.cycleIndex,
        highestDeliveredLevel: it.highestDeliveredLevel,
        revision: it.revision,
        maxPoints: it.maxPoints,
        points: it.points === null ? null : Number(it.points),
        exactPoints: it.points,
        verificationStatus: it.verification?.status || null
      })),
      workshopScore,
      responsePolicySource:resolveEffectiveResponsePolicy(session.config,current.config)?.source,
      permittedIntents:session.status==='ACTIVE'?permittedHelpCycleIntents(current,resolveEffectiveResponsePolicy(session.config,current.config)?.policy.afterHelpLimit!=='KEEP_REVISING'?{
        attempts:current.responses.length,maxAttempts:resolveEffectiveResponsePolicy(session.config,current.config)?.policy.maxAttemptsPerItem??8,maxHelpDeliveries:resolveEffectiveResponsePolicy(session.config,current.config)?.policy.maxHelpDeliveries??3}:undefined)
        .filter(intent=>intent!=='REQUEST_HELP'||current.cycleIndex<(resolveEffectiveResponsePolicy(session.config,current.config)?.policy.maxHelpDeliveries??3)):[],
      previewUsage: { ...session.usage }
    };
  }
}
