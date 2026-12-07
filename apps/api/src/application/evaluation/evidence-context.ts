import crypto from 'node:crypto';
import { ValidationError, requireQuestionHelpPolicy, scoreWorkshop, scoreQuestionComponents, componentScoreMatches, resolveMathVerification } from '@plataforma/domain';
import type { MathVerificationSpec } from '@plataforma/contracts';
import { isBoundMathAudit } from '../math-verification.service.js';

export function canonicalSnapshotJson(value: unknown): string {
  const canonical = (entry: any): any => Array.isArray(entry) ? entry.map(canonical)
    : entry && typeof entry === 'object' ? Object.fromEntries(Object.keys(entry).sort().map(key => [key,canonical(entry[key])])) : entry;
  return JSON.stringify(canonical(value));
}

/** Pure closure: the ledger is already verified. Never retrieve sources or rejudge answers here. */
export function buildQuestionEvaluationSnapshot(input: {
  session: any; version: any; config: any; items: any[]; results: any[];
  evidence: any[]; helps: any[]; responses: any[]; mappings: any[]; assessmentRevision?:any;
}) {
  const { session,version,config } = input;
  const json = (value:any) => typeof value === 'string' ? JSON.parse(value) : value;
  const policySnapshot = json(session.policy_snapshot);
  const policy = requireQuestionHelpPolicy(policySnapshot);
  if (session.scoring_policy !== 'QUESTION_HELP_V1' || config.scoringPolicy !== 'QUESTION_HELP_V1'
    || Number(version.version_number) !== Number(session.workshop_version_number)) {
    throw new ValidationError('La evaluación requiere la política y la versión fijadas de la sesión.');
  }
  const assessmentRevision=json(input.assessmentRevision);
  const overrideSpecs=assessmentRevision?.rules_snapshot?.itemSpecs||{};
  const items = [...input.items].map(row=>{
    const spec=overrideSpecs[row.item_id];if(!spec)return row;
    const original=json(row.config)||{};return {...row,config:{...original,assessmentSpec:spec}};
  }).sort((a,b) => Number(a.phase_index)-Number(b.phase_index) || Number(a.item_index)-Number(b.item_index));
  const configuredIds = (config.phases || []).flatMap((phase:any) => (phase.items || []).map((item:any) => item.id));
  if (!items.length || configuredIds.length !== items.length || configuredIds.some((id:string,i:number) => id !== items[i].item_id)) {
    throw new ValidationError('La versión publicada no contiene la cobertura canónica completa.');
  }
  const evidenceById = new Map(input.evidence.map(row => [row.id,row]));
  const decimal = (value:any) => String(value).replace(/(\.\d*?)0+$/,'$1').replace(/\.$/,'');
  for (const row of input.results) {
    const item = items.find(item => item.item_id === row.item_id);
    if (!item || row.workshop_id !== version.workshop_id || Number(row.version_number) !== Number(version.version_number)
      || decimal(row.max_points) !== decimal(item.max_points)
      || (row.evidence_id && json(evidenceById.get(row.evidence_id)?.context)?.itemId !== row.item_id)) {
      throw new ValidationError('El resultado no corresponde al ítem, versión o evidencia fijados.');
    }
    const deliveries = input.helps.filter(help=>help.item_id===row.item_id).sort((a,b)=>Number(a.cycle_index)-Number(b.cycle_index));
    if (deliveries.length !== Number(row.cycle_index)
      || deliveries.some((help,i)=>Number(help.cycle_index)!==i+1 || ![1,2,3].includes(Number(help.help_level)))
      || Math.max(0,...deliveries.map(help=>Number(help.help_level))) !== Number(row.highest_delivered_level)) {
      throw new ValidationError('El resultado no coincide con las ayudas efectivamente entregadas.');
    }
  }
  const componentScores=new Map<string,any>();
  for(const row of input.results){
    const item=items.find(entry=>entry.item_id===row.item_id)!;const config=json(item.config);const spec=config.assessmentSpec;
    if(spec?.version!==4)continue;
    const persistedResponses=input.responses.filter(response=>response.item_id===row.item_id).sort((a,b)=>Number(a.attempt_number)-Number(b.attempt_number));
    const normalizedResponses=assessmentRevision?.component_response_ledger?.responses?.[row.item_id];
    if(assessmentRevision&&(!Array.isArray(normalizedResponses)||normalizedResponses.length!==persistedResponses.length
      ||normalizedResponses.some((entry:any,index:number)=>Number(entry.attemptNumber)!==Number(persistedResponses[index].attempt_number)
        ||Number(entry.cycleIndex)!==Number(persistedResponses[index].cycle_index))))
      throw new ValidationError('La revisión por componentes ya no corresponde a las respuestas originales.');
    const responses=assessmentRevision?normalizedResponses.map((entry:any)=>({cycleIndex:Number(entry.cycleIndex),verification:json(entry.verification)})):
      persistedResponses.map(response=>({cycleIndex:Number(response.cycle_index),verification:json(response.verification)}));
    const helpRows=assessmentRevision?assessmentRevision.component_response_ledger?.helps?.[row.item_id]:
      input.helps.filter(help=>help.item_id===row.item_id).sort((a,b)=>Number(a.cycle_index)-Number(b.cycle_index)).map(help=>{
        const context=json(help.pedagogy_context)||{},selection=context.hintSelection||{};
        return {cycleIndex:Number(help.cycle_index),helpLevel:Number(help.help_level),componentIds:Array.isArray(selection.targetComponentIds)?selection.targetComponentIds:[]};
      });
    if(assessmentRevision&&(!Array.isArray(helpRows)||helpRows.length!==Number(row.cycle_index)
      ||helpRows.some((help:any,index:number)=>Number(help.cycleIndex)!==index+1||![1,2,3].includes(Number(help.helpLevel)))))
      throw new ValidationError('La revisión por componentes ya no corresponde a las ayudas originales.');
    const adjustments=Array.isArray(row.verification?.componentScoring?.teacherAdjustments)?row.verification.componentScoring.teacherAdjustments:[];
    const expected=scoreQuestionComponents({spec,maxPoints:String(item.max_points),policy,responses,
      helps:helpRows.map((help:any)=>({cycleIndex:Number(help.cycleIndex),helpLevel:Number(help.helpLevel),componentIds:help.componentIds||[]})),
      teacherAdjustments:adjustments.map((entry:any)=>({componentId:String(entry.componentId),achievementBps:Number(entry.achievementBps),
        cycleIndex:Number(entry.cycleIndex),sourceTurn:Number(entry.sourceTurn)})),
      provisional:!['CORRECT','CLOSED_ASSESSED'].includes(row.status)});
    if(!componentScoreMatches(row.verification?.componentScoring,expected))throw new ValidationError('El desglose por componentes no se reproduce desde las respuestas y ayudas persistidas.');
    componentScores.set(row.item_id,expected);
  }
  const score = scoreWorkshop({ policy, items:items.map(item => ({ itemId:item.item_id,maxPoints:String(item.max_points) })),
    results:input.results.map(row => ({ itemId:row.item_id,status:row.status,cycleIndex:Number(row.cycle_index) as 0|1|2|3,
      highestDeliveredLevel:Number(row.highest_delivered_level) as 0|1|2|3,...(componentScores.has(row.item_id)?{assessedPoints:componentScores.get(row.item_id).exactScore,componentScoringVersion:1 as const}:{}) })) });
  for (const row of input.results) {
    const expected = score.items.find(item => item.itemId === row.item_id)!.exactPoints;
    if ((row.points == null ? null : decimal(row.points)) !== expected) {
      throw new ValidationError('El puntaje registrado no coincide con la política fijada y las ayudas entregadas.');
    }
  }
  const ordered = (rows:any[]) => [...rows].sort((a,b) => canonicalSnapshotJson(a).localeCompare(canonicalSnapshotJson(b)));
  // JSON clone detaches the persisted snapshot from all mutable caller objects.
  const componentEngine=componentScores.size>0;
  const snapshot = JSON.parse(canonicalSnapshotJson({ schemaVersion:1, scoringPolicy:'QUESTION_HELP_V1', engineVersion:componentEngine?'question-scoring-1+components-1':'question-scoring-1',
    sessionId:session.id,sessionRevision:Number(session.version),studentId:session.student_id,assignmentId:session.assignment_id,
    workshopId:version.workshop_id,workshopVersionNumber:Number(version.version_number),versionContentHash:version.content_hash,
    ...(assessmentRevision?{componentAssessmentRevision:{id:assessmentRevision.id,revisionNumber:Number(assessmentRevision.revision_number),
      sourceSessionRevision:Number(assessmentRevision.source_session_revision),appliedSessionRevision:Number(assessmentRevision.applied_session_revision),
      sourceEvidenceHash:assessmentRevision.source_evidence_hash,rulesSnapshot:assessmentRevision.rules_snapshot,
      componentResponseLedger:assessmentRevision.component_response_ledger,providerResults:assessmentRevision.provider_results,
      originalItemResults:assessmentRevision.original_item_results}}:{}),
    policySnapshot,evalMode:config.evalMode,items:items.map(item => ({ ...item,config:json(item.config) })),
    results:ordered(input.results),evidence:ordered(input.evidence),helps:ordered(input.helps),responses:ordered(input.responses),
    mappings:ordered(input.mappings),score }));
  return { snapshot,score,snapshotHash:crypto.createHash('sha256').update(canonicalSnapshotJson(snapshot)).digest('hex') };
}

/** Resolve an immutable teacher item; never infer a mathematical answer from regex/prose. */
export function resolveEvidenceContext(config: any, versionNumber: number, evidence: any) {
  const context = typeof evidence.context === 'string' ? JSON.parse(evidence.context) : evidence.context || {};
  if (context.workshopVersionNumber != null && Number(context.workshopVersionNumber) !== Number(versionNumber)) {
    throw new ValidationError('La evidencia no corresponde a la versión de la sesión.');
  }
  const phases = Array.isArray(config.phases) ? config.phases : [];
  let phaseIndex = context.phaseIndex;
  let itemIndex = context.itemIndex;
  // Legacy records are usable only when their item can be identified unambiguously.
  if (!Number.isInteger(phaseIndex) || !Number.isInteger(itemIndex)) {
    const candidates = phases.flatMap((phase: any, pi: number) =>
      (phase.items || []).map((_item: any, ii: number) => ({ pi, ii, phase })));
    const matching = candidates.filter((x: any) => x.phase.name === evidence.activity_phase);
    const unique = matching.length === 1 ? matching : candidates.length === 1 ? candidates : [];
    if (unique.length !== 1) throw new ValidationError('La evidencia necesita el contexto del ejercicio exacto; no se evaluará otra respuesta.');
    phaseIndex = unique[0].pi;
    itemIndex = unique[0].ii;
  }
  const phase = phases[phaseIndex];
  const item = phase?.items?.[itemIndex];
  const question = String(item?.question || item?.q || '').trim();
  if (!item || !question) throw new ValidationError('No se encontró el ejercicio publicado correspondiente a la evidencia.');
  const studentResponse = String(evidence.student_response || '');
  if (!studentResponse.trim()) throw new ValidationError('La evidencia no contiene una respuesta del estudiante.');
  const mathResolution = resolveMathVerification({ policy:item.mathVerificationPolicy, spec:item.mathVerification, expectedSolution:item.expectedSolution });
  const mathVerification: MathVerificationSpec | undefined = mathResolution.capability === 'READY' ? mathResolution.spec : undefined;
  const storedAudit=context.mathNormalizationAudit||context.verification?.mathNormalization||context.verification?.details?.mathNormalization;
  const resolvedItemId=String(context.itemId||item.id||`phase_${phaseIndex}_item_${itemIndex}`);
  const mathVerificationPrecomputed=mathVerification&&isBoundMathAudit(storedAudit,{tenantId:String(evidence.tenant_id||''),
    sessionId:String(evidence.session_id||''),itemId:resolvedItemId,workshopId:String(context.workshopId||''),
    versionNumber:Number(versionNumber),attemptNumber:Number(context.attempts||0),response:studentResponse,spec:mathVerification,
    policy:item.mathVerificationPolicy})?{verificationResponse:storedAudit.verificationResponse,originalResponseHash:storedAudit.originalHash,
      verificationResponseHash:storedAudit.candidateHash,specHash:storedAudit.referenceHash,result:storedAudit.result}:undefined;
  const expectedSolution = mathVerification?.expectedExpression || item.expectedSolution || '';
  const hintsText = /^Pistas: (\d+)$/.exec(String(evidence.help_received || ''));
  const hintsUsed = context.hintsUsed ?? (hintsText ? Number(hintsText[1]) : evidence.help_received === 'Sin ayudas' ? 0 : undefined);
  const attempts = Number(context.attempts ?? evidence.attempts_count);
  const evidenceContext = Number.isInteger(hintsUsed) && hintsUsed >= 0 && Number.isInteger(attempts) && attempts > 0
    ? { hintsUsed, attempts, isIndependent: evidence.is_independent === true && hintsUsed === 0 && attempts === 1 }
    : undefined;
  return {
    question, studentResponse, expectedSolution, mathVerification, mathVerificationPrecomputed, evidenceContext,
    mathVerificationMode:mathResolution.verificationMode,
    mathVerificationReviewReason:mathResolution.requiresReview ? mathResolution.reasons[0] : undefined,
    mathVerificationCapability:mathResolution.capability,
    phaseName: String(phase.name || ''),
    reference: { evidenceId: evidence.id, phaseIndex, itemIndex, workshopVersionNumber: Number(versionNumber) }
  };
}

/** One rubric over the complete workshop, with an independent math check per item. */
export function resolveSessionEvidenceContext(config: any, versionNumber: number, rows: any[]) {
  const latest = new Map<string, ReturnType<typeof resolveEvidenceContext>>();
  const attemptNumber=(row:any)=>{try{return Number((typeof row.context==='string'?JSON.parse(row.context):row.context||{}).attempts||0)}catch{return 0}};
  for (const row of [...rows].sort((a,b) => Number(b.created_at) - Number(a.created_at)||attemptNumber(b)-attemptNumber(a))) {
    const evidence = resolveEvidenceContext(config, versionNumber, row);
    const key = `${evidence.reference.phaseIndex}:${evidence.reference.itemIndex}`;
    if (!latest.has(key)) latest.set(key, evidence);
  }
  const items = (config.phases || []).flatMap((p: any, pi: number) => (p.items || []).map((_i: any, ii: number) => {
    const evidence = latest.get(`${pi}:${ii}`);
    if (!evidence) throw new ValidationError(`Falta evidencia del ejercicio ${ii + 1} de la fase ${pi + 1}; no se generará una nota global parcial.`);
    return evidence;
  })) as Array<ReturnType<typeof resolveEvidenceContext>>;
  if (!items.length) throw new ValidationError('El taller no tiene ejercicios evaluables.');
  const contexts = items.map(i => i.evidenceContext);
  const contextKnown = contexts.every(Boolean);
  const mathEvidence: Array<{ studentResponse: string; spec: MathVerificationSpec;precomputed?:any }> = [];
  for (const item of items) {
    const spec = item.mathVerification;
    if (spec) mathEvidence.push({ studentResponse: item.studentResponse, spec,...(item.mathVerificationPrecomputed?{precomputed:item.mathVerificationPrecomputed}:{}) });
  }
  const reviewReason = items.find(item => item.mathVerificationReviewReason)?.mathVerificationReviewReason;
  return {
    phaseName: 'Taller completo',
    question: items.map((i,n) => `Ejercicio ${n + 1}: ${i.question}`).join('\n\n'),
    studentResponse: items.map(i => i.studentResponse).join('\n\n'),
    expectedSolution: items.map((i,n) => `Ejercicio ${n + 1}: ${i.expectedSolution}`).join('\n\n'),
    mathVerification: undefined, mathEvidence,mathVerificationPrecomputed:undefined,
    mathVerificationMode:items.some(item=>item.mathVerificationMode==='DETERMINISTIC')?'DETERMINISTIC' as const:'NONE' as const,
    mathVerificationReviewReason:reviewReason,
    mathVerificationCapability:reviewReason ? 'REVIEW_REQUIRED' : 'READY',
    evidenceContext: contextKnown ? {
      hintsUsed: contexts.reduce((s,c) => s + c!.hintsUsed, 0),
      attempts: Math.max(...contexts.map(c => c!.attempts)),
      isIndependent: contexts.every(c => c!.isIndependent)
    } : undefined,
    reference: { evidenceIds: items.map(i => i.reference.evidenceId), items: items.map(i => i.reference), workshopVersionNumber: Number(versionNumber) }
  };
}
