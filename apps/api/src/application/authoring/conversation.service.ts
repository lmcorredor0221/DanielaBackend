import {graphIssues} from '@plataforma/domain';
import {FunctionGraphSchema, graphInputs, type FunctionGraph} from '@plataforma/contracts';
import crypto from 'node:crypto';
import type pg from 'pg';
import type { AgentRequest, AgentResponse } from '@plataforma/contracts';
import { AUTHORING_QUESTIONS, PromptRegistry, type AuthoringGuidancePromptInput } from '@plataforma/agents';
import { canonicalAuthoringJson } from '@plataforma/domain';
import { AiRuntime } from '../../services/ai-runtime.js';
import type { DraftActor } from './draft-service.js';
import { AuthoringDraftService } from './draft-service.js';
import { AuthoringContextService, type AuthorizedAuthoringContext } from './context.service.js';
import { resolveWorkshopLanguage } from '@plataforma/contracts';

type TurnAction = 'MESSAGE' | 'EXPLAIN' | 'EXAMPLE';
type GuidanceIntent = 'HELP' | 'EXAMPLE' | 'CLARIFY' | 'ANSWER_CANDIDATE' | 'OTHER';
type RecentMessage = { role: 'teacher' | 'daniela'; content: string };

export interface AuthoringConversationInput {
  subjectId: string;
  draftId?: string;
  expectedRevision?: number;
  questionId: string;
  message: string;
  action?: TurnAction;
  requestId?: string;
  currentDraft?: Record<string, unknown>;
  recentMessages?: RecentMessage[];
  knowledgeSourceIds?: string[];
}

export interface AuthoringGuidanceResult {
  success: true;
  agent: 'AuthoringAgent';
  intent: GuidanceIntent;
  questionId: string;
  reply: string;
  suggestedValue: string | null;
  graph?: FunctionGraph;
  assumptions: string[];
  contextFieldsUsed: string[];
  confidence: number;
  appliedPatch: Record<string, never>;
  transition: 'STAY';
  source: 'catalog' | 'llm' | 'catalog_fallback' | 'template';
  fallbackReason?: 'AI_UNAVAILABLE' | 'INVALID_MODEL_OUTPUT' | 'AI_OUTPUT_TRUNCATED';
  contextHash: string;
}

export interface AuthoringConversationPorts {
  loadDraft?: (actor: DraftActor, draftId: string) => Promise<any>;
  resolveContext?: (actor: DraftActor, subjectId: string, sourceIds: string[], options: { includeCurriculum: boolean; includeSourceExcerpts: boolean; workshopDraftId?: string }) => Promise<AuthorizedAuthoringContext>;
  dispatch?: (request: AgentRequest) => Promise<AgentResponse>;
}

const MAX_CACHE = 64;
const CACHE_TTL_MS = 20_000;
const resultCache = new Map<string, { expiresAt: number; value: AuthoringGuidanceResult }>();
const inFlight = new Map<string, Promise<AuthoringGuidanceResult>>();
const digest = (value: unknown) => crypto.createHash('sha256').update(canonicalAuthoringJson(value)).digest('hex');
const plain = (value: unknown, max: number) => typeof value === 'string' ? value.trim().slice(0, max) : '';
function explicitlyRequestsRubricExample(message: string): boolean {
  const normalized = String(message || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return /^(?:dame|muestra|pon|crea|inventa|hazme|haz|me puedes|podrias|puedes)\b.{0,80}\b(?:ejemplo|propuesta)\b/.test(normalized);
}

function boundedRecent(messages: RecentMessage[] = []): RecentMessage[] {
  return messages.slice(-6).map(message => ({ role: message.role, content: plain(message.content, 500) }));
}

function currentValues(input: AuthoringConversationInput, savedConfig: Record<string, unknown> = {}): Record<string, unknown> {
  const client = input.currentDraft || {};
  const clientConfig = client.config && typeof client.config === 'object' && !Array.isArray(client.config)
    ? client.config as Record<string, unknown> : client;
  return { ...savedConfig, ...clientConfig };
}

function compactDraft(questionId: string, values: Record<string, unknown>, context: AuthorizedAuthoringContext, title?: string): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  result.workshopLanguage=resolveWorkshopLanguage(values.language??values.lang);
  if (title || values.title) result.title = plain(title || values.title, 180);
  const fields = [
    'objective','prerequisites','outOfScope','interactionPolicy','explainWhen','hintsPolicy','maxHints',
    'hintGenerationMode','effortTolerancePercent','feedbackPolicy','adaptationPolicy','evidencesToCollect',
    'recheckExercise','achievementCriterion','evalMode','visualStyle','weight','exampleQ','exampleA'
  ];
  for (const key of fields) {
    const value = values[key];
    if (typeof value === 'string') result[key] = value.trim().slice(0, 700);
    else if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
  }
  const focus = (values.curriculumFocus && typeof values.curriculumFocus === 'object' ? values.curriculumFocus : {}) as Record<string, unknown>;
  const competencyIds = Array.isArray(focus.competencyIds) ? focus.competencyIds : values.competencyIds;
  const ids = Array.isArray(competencyIds) ? competencyIds
    : Array.isArray(values.compIds) ? values.compIds : [];
  const allowedCompetencies = new Set(context.competencies.map(item => item.id));
  result.competencies = ids.filter((id): id is string => typeof id === 'string' && allowedCompetencies.has(id))
    .map(id => context.competencies.find(item => item.id === id)?.name).filter(Boolean).slice(0, 12);
  const selectNames = (catalog: Array<{id:string;[key:string]:any}> | undefined, key: string, fields: string[]) => {
    const selected = Array.isArray(focus[key]) ? focus[key] as unknown[] : [];
    return selected.slice(0,16).flatMap(id => typeof id==='string'
      ? (catalog||[]).filter(item=>item.id===id).map(item=>Object.fromEntries(['id',...fields].map(field=>[field,item[field]]))) : []);
  };
  result.curriculumFocus={competencyIds:ids.filter((id):id is string=>typeof id==='string'&&allowedCompetencies.has(id)),competencies:ids.flatMap(id=>typeof id==='string'?context.competencies.filter(item=>item.id===id).map(item=>({id:item.id,name:item.name})):[]),
    concepts:selectNames(context.curriculum?.concepts,'conceptIds',['name','description']),
    learningObjectives:selectNames(context.curriculum?.learningObjectives,'learningObjectiveIds',['text']),
    curriculumCriteria:selectNames(context.curriculum?.curriculumCriteria,'curriculumCriterionIds',['text'])};
  const phases = Array.isArray(values.phases) ? values.phases : [];
  if (phases.length) {
    result.phases = phases.slice(0, 4).map((phase: any) => ({
      name: plain(phase?.name, 120),
      items: Array.isArray(phase?.items) ? phase.items.slice(0, 3).map((item: any) => ({
        question: plain(item?.question || item?.prompt || item?.text, 300),
        hints: Array.isArray(item?.hints) ? item.hints.slice(0, 2).map((hint: unknown) => plain(hint, 160)) : []
      })) : []
    }));
  }
  const rubric = Array.isArray(values.rubricCriteria) ? values.rubricCriteria : [];
  if (rubric.length) result.rubricCriteria = rubric.slice(0, 8).map((item: any) => ({
    name: plain(item?.name, 120), description: plain(item?.desc || item?.description, 250),
    weight: typeof item?.weight === 'number' ? item.weight : undefined
  }));
  if (questionId === 'visualStyle' && values.visualSupport && typeof values.visualSupport === 'object') {
    const support = values.visualSupport as Record<string, any>;
    if(support.type==='FUNCTION_GRAPH'&&Array.isArray(support.selectedQuestions)&&(support.selectedQuestions.length>8||
       support.selectedQuestions.some((q:any)=>String(q.text||'').length>8000||String(q.scenario||'').length>8000)))
       throw Object.assign(new Error('Divide la selección en grupos de hasta ocho preguntas. Conserva las condiciones completas o usa la edición manual.'),{status:422,code:'GRAPH_CONTEXT_LIMIT'});
    const current = support.current || {};
    const lines = (value: unknown, max: number, length: number) => Array.isArray(value) ? value.slice(0, max).map(item => plain(item, length)).filter(Boolean) : [];
    result.visualSupport = {
      ...(support.type==='FUNCTION_GRAPH'?{
        panelCount:support.panelCount===2?2:1,
        targetPanel:['A','B'].includes(support.targetPanel)?support.targetPanel:null,
        currentGraph:FunctionGraphSchema.safeParse(support.currentGraph).data??null
      }:{}),
      type: ['FUNCTION_GRAPH','TABLE','SEQUENCE','RESPONSE_ORGANIZER','ANALOGOUS_EXAMPLE'].includes(support.type) ? support.type : 'TABLE',
      scope: support.scope === 'QUESTION' ? 'QUESTION' : 'PHASE',
      phase: { name: plain(support.phase?.name,120), learningGoal: plain(support.phase?.learningGoal,200) },
      selectedQuestions: Array.isArray(support.selectedQuestions) ? support.selectedQuestions.slice(0,8).map((item: any) => ({
        id: plain(item?.id,80), text: plain(item?.text,support.type==='FUNCTION_GRAPH'?8000:600), scenario: plain(item?.scenario,support.type==='FUNCTION_GRAPH'?8000:180),
        learningPurpose: plain(item?.learningPurpose,80), expectedEvidence: plain(item?.expectedEvidence,100)
      })) : [],
      current: { title: plain(current.title,120), content: plain(current.content,500), rows: lines(current.rows,8,60),
        columns: lines(current.columns,6,40), altText: plain(current.altText,180) }
    };
  }
  if (questionId === 'title' && !result.title) result.title = '';
  return result;
}

function fallback(question: (typeof AUTHORING_QUESTIONS)[number], contextHash: string,
  source: AuthoringGuidanceResult['source'] = 'catalog', fallbackReason?: AuthoringGuidanceResult['fallbackReason'], action?: TurnAction): AuthoringGuidanceResult {
  const reply = fallbackReason === 'AI_OUTPUT_TRUNCATED'
    ? 'La respuesta de la IA quedó incompleta. Tus campos se conservan; puedes reintentar o continuar editando manualmente.'
    : source === 'catalog'
    ? `Para qué sirve: ${question.purpose}\nQué se espera: ${question.expectedFormat}\n${question.basicHelp}`
    : action === 'EXAMPLE'
      ? 'No pude generar un ejemplo adaptado en este momento. Tu taller no cambió; vuelve a intentarlo o escribe un ejemplo manualmente.'
      : `La ayuda contextual no está disponible ahora. Puedes continuar manualmente con esta guía del catálogo: ${question.basicHelp}`;
  return { success: true, agent: 'AuthoringAgent', intent: source === 'catalog' ? 'HELP' : 'CLARIFY', questionId: question.id,
    reply, suggestedValue: null, assumptions: [], contextFieldsUsed: [], confidence: source === 'catalog' ? 1 : 0,
    appliedPatch: {}, transition: 'STAY', source, ...(fallbackReason ? { fallbackReason } : {}), contextHash };
}

function parseModelReply(response: AgentResponse, questionId: string, contextHash: string, visual?:any): AuthoringGuidanceResult | null {
  if (response.status !== 'COMPLETED') return null;
  const raw = response.output?.reply;
  if (typeof raw !== 'string') return null;
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { return null; }
  const intents: GuidanceIntent[] = ['HELP','EXAMPLE','CLARIFY','ANSWER_CANDIDATE','OTHER'];
  if (!parsed || !intents.includes(parsed.intent) || typeof parsed.reply !== 'string'
    || !parsed.reply.trim() || parsed.reply.length > 2_000) return null;
  if (parsed.suggestedValue !== null && parsed.suggestedValue !== undefined
    && (typeof parsed.suggestedValue !== 'string' || parsed.suggestedValue.length > 1_000)) return null;
  if (!Array.isArray(parsed.assumptions) || parsed.assumptions.length > 5
    || parsed.assumptions.some((item: unknown) => typeof item !== 'string' || item.length > 300)) return null;
  if (!Array.isArray(parsed.contextFieldsUsed) || parsed.contextFieldsUsed.length > 12
    || parsed.contextFieldsUsed.some((item: unknown) => typeof item !== 'string' || item.length > 80)) return null;
  if (typeof parsed.confidence !== 'number' || !Number.isFinite(parsed.confidence) || parsed.confidence < 0 || parsed.confidence > 1) return null;
  let graph:FunctionGraph|undefined;
  if(visual?.type==='FUNCTION_GRAPH'&&parsed.intent!=='CLARIFY'){
    const proposal=FunctionGraphSchema.safeParse(parsed.graph);
    if(!proposal.success||proposal.data.panels.length!==visual.panelCount)return null;
    graph=proposal.data;
    if(visual.targetPanel&&visual.currentGraph?.panels.length!==visual.panelCount)return null;
    if(visual.targetPanel)
      graph.panels=graph.panels.map((panel,i)=>panel.id===visual.targetPanel?panel:visual.currentGraph.panels[i]);
    if(visual.selectedQuestions.some((q:any)=>graphInputs({question:q.text,scenario:q.scenario})>graph!.panels.length||graphIssues({question:q.text,scenario:q.scenario},graph!).length>0))return null;
  }
  return { success: true, agent: 'AuthoringAgent', intent: parsed.intent, questionId,...(graph?{graph}:{}),
    reply: parsed.reply.trim(), suggestedValue: parsed.suggestedValue?.trim() || null,
    assumptions: parsed.assumptions.map((item: string) => item.trim()),
    contextFieldsUsed: parsed.contextFieldsUsed.map((item: string) => item.trim()), confidence: parsed.confidence,
    appliedPatch: {}, transition: 'STAY', source: 'llm', contextHash };
}

function rubricExample(questionId: string, contextHash: string, draft: Record<string, unknown>, context: AuthorizedAuthoringContext): AuthoringGuidanceResult {
  const objective = plain(draft.objective, 260);
  const firstQuestion = plain((draft.phases as any[])?.flatMap(phase => phase?.items || [])[0]?.question, 200);
  const concept = plain(context.curriculum?.concepts?.[0]?.name, 120);
  const learningFocus = objective ? `el objetivo «${objective}»` : `los aprendizajes de ${plain(context.subjectName, 120) || 'la asignatura'}`;
  const conceptRef = concept ? `, en particular «${concept}»,` : '';
  const activityRef = firstQuestion ? `la actividad «${firstQuestion}»` : 'una actividad del taller';
  const reply = [
    'Ejemplo de cómo podría quedar la rúbrica de tu taller (propuesta editable; no es política institucional ni se ha guardado):',
    '',
    'Criterio 1 · Comprensión conceptual — 30 %',
    `Descriptor: Explica con sus palabras qué exige ${learningFocus}${conceptRef} y reconoce las ideas necesarias para responder.`,
    '',
    'Criterio 2 · Aplicación y procedimiento — 40 %',
    `Descriptor: Desarrolla ${activityRef}, presenta los pasos o decisiones principales y los relaciona con ${learningFocus}.`,
    '',
    'Criterio 3 · Justificación y comprobación — 30 %',
    `Descriptor: Justifica por qué su respuesta o producto responde a ${learningFocus} y comprueba su conclusión con los datos o condiciones del caso.`,
    '',
    'Los pesos suman 100 %. En el editor estructurado agrega cada nombre, descriptor y peso para revisarlos. Este ejemplo no define la escala numérica: el cálculo actual limita la nota a 1.0–5.0, aunque el texto de escala del motor anuncia 0.0–5.0.'
  ].join('\n');
  return { success: true, agent: 'AuthoringAgent', intent: 'EXAMPLE', questionId, reply, suggestedValue: null,
    assumptions: objective ? [] : ['Aún no hay un objetivo definido; el ejemplo usa la asignatura y se debe ajustar al completar el objetivo.'],
    contextFieldsUsed: [objective ? 'objective' : 'subjectName', ...(concept ? ['curriculum.concepts'] : []), ...(firstQuestion ? ['phases'] : [])],
    confidence: objective ? 0.9 : 0.75, appliedPatch: {}, transition: 'STAY', source: 'template', contextHash };
}

export class AuthoringConversationService {
  private readonly drafts: AuthoringDraftService;
  private readonly contexts: AuthoringContextService;

  constructor(private readonly pool: pg.Pool, private readonly ports: AuthoringConversationPorts = {}) {
    this.drafts = new AuthoringDraftService(pool);
    this.contexts = new AuthoringContextService(pool);
  }

  private async loadDraft(actor: DraftActor, id: string) {
    return this.ports.loadDraft ? this.ports.loadDraft(actor, id) : this.drafts.get(actor, id);
  }

  private async resolveContext(actor: DraftActor, subjectId: string, sourceIds: string[],workshopDraftId?:string) {
    const options = { includeCurriculum: true, includeSourceExcerpts: true, ...(workshopDraftId ? { workshopDraftId } : {}) };
    return this.ports.resolveContext
      ? this.ports.resolveContext(actor, subjectId, sourceIds, options)
      : this.contexts.resolveAuthorizedContext(actor, subjectId, sourceIds, options);
  }

  async assist(actor: DraftActor, input: AuthoringConversationInput): Promise<AuthoringGuidanceResult> {
    const question = AUTHORING_QUESTIONS.find(item => item.id === input.questionId);
    if (!question) throw Object.assign(new Error('La pregunta guía no existe.'), { status: 400, code: 'AUTHORING_QUESTION_UNKNOWN' });

    let savedDraft: any;
    if (input.draftId) {
      savedDraft = await this.loadDraft(actor, input.draftId);
      if (savedDraft.subjectId !== input.subjectId) {
        throw Object.assign(new Error('El borrador no pertenece a esta asignatura.'), { status: 404, code: 'NOT_FOUND' });
      }
      if (input.expectedRevision !== undefined && savedDraft.revision !== input.expectedRevision) {
        throw Object.assign(new Error('El borrador cambió; actualiza la pantalla y vuelve a consultar.'), { status: 409, code: 'DRAFT_REVISION_CONFLICT' });
      }
    }

    const values = currentValues(input, savedDraft?.config || {});
    const storedSources = Array.isArray(values.knowledgeSourceIds) ? values.knowledgeSourceIds : [];
    const requestedSources = [...new Set([...(input.knowledgeSourceIds || []), ...storedSources]
      .filter((id): id is string => typeof id === 'string').slice(0, 12))];

    // Subject, tenant, teacher and source ownership are checked before any LLM dispatch.
    const context = await this.resolveContext(actor, input.subjectId, requestedSources,input.draftId);
    const compact = compactDraft(question.id, values, context, savedDraft?.title);
    const recentMessages = boundedRecent(input.recentMessages);
    const action = input.action || 'MESSAGE';
    const contextHash = digest({ tenantId: actor.tenantId, userId: actor.userId, subjectId: input.subjectId,
      draftId: input.draftId || null, revision: savedDraft?.revision ?? input.expectedRevision ?? null,
      questionId: question.id, action, message: input.message.trim(), compact, recentMessages,
      sourceIds: requestedSources, sourceExcerpts: context.sourceExcerpts || [], curriculum: context.curriculum || null,
      promptVersion: PromptRegistry.require('authoring:contextual_guidance').version });

    if (action === 'EXPLAIN') return fallback(question, contextHash);
    if ((action === 'EXAMPLE' || action === 'MESSAGE') && question.kind === 'rubric'
      && explicitlyRequestsRubricExample(input.message)) {
      return rubricExample(question.id, contextHash, compact, context);
    }

    const cached = resultCache.get(contextHash);
    if (cached && cached.expiresAt > Date.now()) return cached.value;
    const pending = inFlight.get(contextHash);
    if (pending) return pending;

    const work = this.generate(actor, input, question, context, compact, recentMessages, contextHash, action);
    inFlight.set(contextHash, work);
    try {
      const value = await work;
      resultCache.delete(contextHash);
      // A fallback is not a completed proposal: allow an explicit retry immediately.
      if (value.source !== 'catalog_fallback') resultCache.set(contextHash, { expiresAt: Date.now() + CACHE_TTL_MS, value });
      while (resultCache.size > MAX_CACHE) resultCache.delete(resultCache.keys().next().value!);
      return value;
    } finally {
      inFlight.delete(contextHash);
    }
  }

  private async generate(actor: DraftActor, input: AuthoringConversationInput,
    question: (typeof AUTHORING_QUESTIONS)[number], context: AuthorizedAuthoringContext,
    currentDraft: Record<string, unknown>, recentMessages: RecentMessage[], contextHash: string,
    action: TurnAction): Promise<AuthoringGuidanceResult> {
    const promptDef = PromptRegistry.require<AuthoringGuidancePromptInput>('authoring:contextual_guidance');
    const contextForModel = {
      institutionName: context.institutionName.slice(0, 160), subjectId: context.subjectId,
      subjectName: context.subjectName.slice(0, 200), gradeLevel: context.gradeLevel.slice(0, 80),
      competencies: Array.isArray((currentDraft.curriculumFocus as any)?.competencies)&&((currentDraft.curriculumFocus as any).competencies.length)
        ? (currentDraft.curriculumFocus as any).competencies.slice(0,12).map((item:any)=>({id:String(item.id),name:String(item.name).slice(0,140)}))
        : context.competencies.slice(0, 18).map(item => ({ id: item.id, name: item.name.slice(0, 140) })),
      tutorRules: context.tutorRules.slice(0, 8).map(rule => ({
        kind: plain(rule.kind, 60), rule: plain(rule.rule, 300)
      })), knowledgeMode: context.knowledgeMode,
      authorizedSources: context.knowledgeSources.filter(source => source.verified).slice(0, 8)
        .map(source => ({ title: source.title.slice(0, 160), type: source.type, verified: true })),
      curriculum: currentDraft.curriculumFocus || { learningObjectives: [], concepts: [], curriculumCriteria: [] },
      sourceExcerpts: (context.sourceExcerpts || []).slice(0, 4).map(item => ({ ...item, sourceTitle: item.sourceTitle.slice(0, 120), title: item.title.slice(0, 100), content: item.content.slice(0, 800) })),
      missingFields: context.missingFields.slice(0, 12)
    };
    const promptInput: AuthoringGuidancePromptInput = {
      question: { id: question.id, label: question.label, questionText: question.questionText,
        purpose: question.purpose, effect: question.effect, expectedFormat: question.expectedFormat,
        basicHelp: question.basicHelp, kind: question.kind },
      action, message: input.message.trim().slice(0, 1_200), context: contextForModel,
      currentDraft, recentMessages
    };
    try {
      const runtime = await AiRuntime.forTenant(actor.tenantId);
      // Reuse the configured output limit, with a short-guidance ceiling; avoid
      // spending this small response budget on provider reasoning (as in the composer).
      const maxOutputTokens = Math.max(1, Math.min(2000, Math.floor(Number(runtime.config.maxOutputTokens) || 1500)));
      const request: AgentRequest = {
        requestId: `authoring_guidance_${input.requestId || crypto.randomUUID()}`,
        correlationId: `authoring_guidance_${contextHash.slice(0, 32)}`,
        tenantId: actor.tenantId, userId: actor.userId,
        agentType: 'AuthoringAgent', taskType: 'contextual_guidance',
        usageContext: { workflowId: contextHash.slice(0, 32), workflowType: 'AUTHORING_GUIDANCE', stage: 'GUIDANCE' },
        policyVersion: `authoring-contextual-guidance-${promptDef.version}`,
        contextReferences: context.knowledgeSources.filter(source => source.verified).map(source => source.id),
        constraints: { language: 'es', maxOutputTokens, temperature: 0.2, promptCacheEligible: true, reasoningEffort: 'none', maxAttempts: 1 },
        input: { systemPrompt: promptDef.compileSystemPrompt(promptInput), prompt: 'Ayuda al docente con la consulta actual respetando el contrato JSON.' }
      };
      const response = this.ports.dispatch ? await this.ports.dispatch(request) : await runtime.gateway.execute(request);
      return parseModelReply(response, question.id, contextHash,currentDraft.visualSupport) || fallback(question, contextHash, 'catalog_fallback', 'INVALID_MODEL_OUTPUT', action);
    } catch (error) {
      const reason = (error as {code?:string})?.code === 'AI_OUTPUT_TRUNCATED' ? 'AI_OUTPUT_TRUNCATED' : 'AI_UNAVAILABLE';
      return fallback(question, contextHash, 'catalog_fallback', reason, action);
    }
  }
}
