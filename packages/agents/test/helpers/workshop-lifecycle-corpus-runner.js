import crypto from 'node:crypto';

const CREATION_MODES = new Set(['MANUAL', 'AI', 'DOCUMENT']);
const EVALUATION_MODES = new Set(['Manual', 'Híbrida', 'Automática']);
const REVIEW_STATUSES = new Set(['PENDING_REVIEW', 'APPROVED']);
const EXPECTED_SOURCE_ADMISSIONS = new Set(['NO_SOURCES_REQUIRED', 'AUTHORIZED_ONLY', 'BLOCKED_NO_AUTHORIZED_CONTEXT']);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function sha256(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function requireString(value, label) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}: expected non-empty string`);
}

/** Validate lifecycle fixtures without treating pending expectations as human labels. */
export function validateWorkshopLifecycleCorpus(cases) {
  if (!Array.isArray(cases) || cases.length === 0) throw new Error('Lifecycle corpus must contain cases');
  const ids = new Set();
  const snapshots = [];

  for (const [index, row] of cases.entries()) {
    const label = row?.id || `case ${index + 1}`;
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error(`${label}: case must be an object`);
    if (row.schemaVersion !== 1) throw new Error(`${label}: unsupported schemaVersion`);
    requireString(row.id, label);
    if (ids.has(row.id)) throw new Error(`Duplicate lifecycle case id: ${row.id}`);
    ids.add(row.id);
    if (!['EVALUATION', 'GUARD_ONLY'].includes(row.scenarioType)) throw new Error(`${label}: unsupported scenarioType`);
    requireString(row.institution?.id, `${label}.institution.id`);
    if (row.institution?.isSynthetic !== true) throw new Error(`${label}: institution fixture must be marked synthetic`);
    requireString(row.subject?.id, `${label}.subject.id`);
    requireString(row.subject?.gradeLevel, `${label}.subject.gradeLevel`);
    if (!CREATION_MODES.has(row.authoring?.creationMode)) throw new Error(`${label}: unsupported creationMode`);
    if (!Array.isArray(row.authoring.operations)) throw new Error(`${label}: authoring.operations is required`);

    const snapshot = row.workshopSnapshot;
    requireString(snapshot?.id, `${label}.workshopSnapshot.id`);
    if (!Number.isInteger(snapshot?.versionNumber) || snapshot.versionNumber < 1) throw new Error(`${label}: invalid snapshot version`);
    if (snapshot?.publicationState !== 'PUBLISHED_TEST_FIXTURE') throw new Error(`${label}: snapshot must be an explicit test fixture`);
    requireString(snapshot.item?.id, `${label}.workshopSnapshot.item.id`);
    requireString(snapshot.item?.question, `${label}.workshopSnapshot.item.question`);
    if (!Array.isArray(snapshot.item?.rubricCriteria) || !snapshot.item.rubricCriteria.length) {
      throw new Error(`${label}: snapshot rubricCriteria is required`);
    }
    snapshots.push({ id: row.id, hash: sha256(snapshot) });

    const review = row.review;
    if (!REVIEW_STATUSES.has(review?.status)) throw new Error(`${label}: review status is required`);
    if (review.status === 'PENDING_REVIEW') {
      if (review.reviewerId != null || review.reviewedAt != null || review.reviewedHash != null) {
        throw new Error(`${label}: pending cases cannot claim human review metadata`);
      }
    } else {
      requireString(review.reviewerId, `${label}.reviewerId`);
      requireString(review.reviewedAt, `${label}.reviewedAt`);
      if (!/^[a-f0-9]{64}$/i.test(review.reviewedHash || '')) throw new Error(`${label}: approved case needs reviewedHash`);
    }

    const source = row.sourceAdmission;
    if (!source || !EXPECTED_SOURCE_ADMISSIONS.has(source.expected)) throw new Error(`${label}: sourceAdmission expectation is required`);
    const allowed = new Set(snapshot.authorizedSourceIds || []);
    const candidates = new Set(source.candidateSourceIds || []);
    const retrieved = source.retrievedSourceIds || [];
    const filtered = source.filteredSourceIds || [];
    if (retrieved.some(id => !allowed.has(id))) throw new Error(`${label}: retrieved source is not authorized by the snapshot`);
    if (filtered.some(id => !candidates.has(id)) || filtered.some(id => retrieved.includes(id))) {
      throw new Error(`${label}: filtered/retrieved source provenance is inconsistent`);
    }
    if (source.expected === 'NO_SOURCES_REQUIRED' && (snapshot.knowledgeMode !== 'AI_ONLY'
      || allowed.size || candidates.size || retrieved.length || filtered.length)) {
      throw new Error(`${label}: AI_ONLY fixture must not carry document sources`);
    }
    if (source.expected === 'AUTHORIZED_ONLY' && (snapshot.knowledgeMode !== 'STRICT_DOCS'
      || !retrieved.length || retrieved.some(id => !allowed.has(id)))) {
      throw new Error(`${label}: authorized source coverage is missing`);
    }
    if (source.expected === 'BLOCKED_NO_AUTHORIZED_CONTEXT'
      && (retrieved.length || source.blockedByStrictDocs !== true || snapshot.knowledgeMode !== 'STRICT_DOCS')) {
      throw new Error(`${label}: STRICT_DOCS must block without retrieved authorized context`);
    }

    const evidence = row.studentEvidence;
    if (!evidence || !Array.isArray(evidence.helpEvents)) throw new Error(`${label}: helpEvents ledger is required`);
    const delivered = evidence.helpEvents.filter(event => event.deliveryStatus === 'DELIVERED');
    const blocked = evidence.helpEvents.filter(event => event.deliveryStatus === 'BLOCKED');
    delivered.forEach((event, i) => {
      if (event.level !== i + 1 || !['TEACHER', 'LLM', 'PERSISTED'].includes(event.sourceKind)) {
        throw new Error(`${label}: delivered help must preserve ordered level and source provenance`);
      }
      requireString(event.content, `${label}.helpEvents[${i}].content`);
    });
    if (Number(evidence.hintsUsed || 0) !== delivered.length) throw new Error(`${label}: hintsUsed must equal delivered help events`);
    if (blocked.some(event => event.level <= delivered.length || !event.blockReason)) {
      throw new Error(`${label}: blocked help cannot be counted as delivered and needs a reason`);
    }
    if (evidence.attempts != null && !Number.isInteger(evidence.attempts)) throw new Error(`${label}: attempts must be an integer`);
    if (evidence.evidenceContextSource === 'PERSISTED_LEDGER'
      && (!Number.isInteger(evidence.hintsUsed) || evidence.hintsUsed < 0
        || !Number.isInteger(evidence.attempts) || evidence.attempts < 1
        || typeof evidence.isIndependent !== 'boolean')) {
      throw new Error(`${label}: persisted evidence context must contain attempts, hints and independence`);
    }
    if (evidence.isIndependent === true && (evidence.hintsUsed > 0 || evidence.attempts > 1)) {
      // Contradictory ledgers are intentionally represented only by evaluation cases.
      if (row.scenarioType !== 'EVALUATION') throw new Error(`${label}: only evaluation fixtures may exercise context conflicts`);
    }

    if (row.scenarioType === 'EVALUATION') {
      if (!EVALUATION_MODES.has(row.evaluationMode || 'Automática')) {
        throw new Error(`${label}: unsupported evaluation mode`);
      }
      requireString(evidence.response, `${label}.studentEvidence.response`);
      if (!row.evaluatorFixture || !row.expectedRuntimeContract) throw new Error(`${label}: evaluation fixture/contract required`);
      if (!['VERIFIED', 'INCONSISTENT', 'UNVERIFIABLE', 'NOT_APPLICABLE'].includes(row.expectedRuntimeContract.mathStatus)) {
        throw new Error(`${label}: invalid expected mathStatus`);
      }
      if (!['VERIFIED', 'MISSING', 'CONFLICT'].includes(row.expectedRuntimeContract.contextStatus)) {
        throw new Error(`${label}: invalid expected contextStatus`);
      }
      if (!['PRESENT_REVIEW_REQUIRED', 'ABSENT'].includes(row.expectedRuntimeContract.proposal)) {
        throw new Error(`${label}: invalid proposal expectation`);
      }
    } else if (!row.expectedRuntimeContract) {
      throw new Error(`${label}: guard-only fixture needs expectedRuntimeContract`);
    }
  }

  return {
    caseCount: cases.length,
    uniqueIds: ids.size,
    evaluationCases: cases.filter(row => row.scenarioType === 'EVALUATION').length,
    guardOnlyCases: cases.filter(row => row.scenarioType === 'GUARD_ONLY').length,
    creationModes: [...new Set(cases.map(row => row.authoring.creationMode))].sort(),
    humanReviewedCount: cases.filter(row => row.review.status === 'APPROVED').length,
    pendingReviewCount: cases.filter(row => row.review.status === 'PENDING_REVIEW').length,
    deliveredHelpLevels: [...new Set(cases.flatMap(row => row.studentEvidence.helpEvents
      .filter(event => event.deliveryStatus === 'DELIVERED').map(event => event.level)))].sort(),
    blockedHelpCases: cases.filter(row => row.studentEvidence.helpEvents.some(event => event.deliveryStatus === 'BLOCKED')).length,
    sourceBoundaryCases: cases.filter(row => row.sourceAdmission.expected !== 'NO_SOURCES_REQUIRED').length,
    snapshotHashes: snapshots
  };
}

function getMathStatus(result) {
  const statuses = [
    result.auditTrail?.mathVerification?.status,
    ...(result.auditTrail?.mathEvidenceResults || []).map(entry => entry.status)
  ].filter(Boolean);
  if (statuses.includes('INCONSISTENT')) return 'INCONSISTENT';
  if (statuses.includes('UNVERIFIABLE')) return 'UNVERIFIABLE';
  return statuses.length ? 'VERIFIED' : 'NOT_APPLICABLE';
}

/** Replay the fixed evaluator extraction through EvaluationService; no live LLM, API or DB. */
export async function replayWorkshopLifecycleCorpus(cases, EvaluationService) {
  const inventory = validateWorkshopLifecycleCorpus(cases);
  const rows = [];
  for (const fixture of cases.filter(row => row.scenarioType === 'EVALUATION')) {
    let completionCalls = 0;
    const service = new EvaluationService({
      complete: async () => {
        completionCalls++;
        return { text: JSON.stringify(fixture.evaluatorFixture) };
      }
    });
    const evidence = fixture.studentEvidence;
    const expected = fixture.expectedRuntimeContract;
    const result = await service.evaluate({
      workshopTitle: fixture.workshopSnapshot.id,
      phaseName: 'Fase de fixture',
      question: fixture.workshopSnapshot.item.question,
      studentResponse: evidence.response,
      expectedSolution: fixture.workshopSnapshot.item.expectedSolution || '',
      mathVerification: fixture.workshopSnapshot.item.mathVerification,
      mathEvidence: evidence.mathEvidence || [],
      evidenceContext: evidence.evidenceContextSource === 'PERSISTED_LEDGER'
        ? { hintsUsed: evidence.hintsUsed, attempts: evidence.attempts, isIndependent: evidence.isIndependent }
        : undefined,
      rubricCriteria: fixture.workshopSnapshot.item.rubricCriteria,
      assignmentEvalMode: fixture.evaluationMode || 'Automática',
      // The real evaluator route passes false and stores every proposal for review.
      tenantAutoAllowed: false,
      minConfidence: 75,
      ragContextChunks: fixture.sourceAdmission.retrievedSourceIds.map(sourceId => ({
        id: `chunk_${sourceId}`, sourceTitle: 'Synthetic authorized source', content: 'Controlled source snippet.'
      }))
    });

    const mathStatus = getMathStatus(result);
    const contextStatus = result.auditTrail?.evidenceContextStatus || 'MISSING';
    const proposalStatus = result.proposal ? 'PRESENT_REVIEW_REQUIRED' : 'ABSENT';
    if (completionCalls !== 1) throw new Error(`${fixture.id}: expected exactly one fixed extraction replay`);
    if (mathStatus !== expected.mathStatus) throw new Error(`${fixture.id}: mathStatus ${mathStatus}, expected ${expected.mathStatus}`);
    if (contextStatus !== expected.contextStatus) throw new Error(`${fixture.id}: contextStatus ${contextStatus}, expected ${expected.contextStatus}`);
    if (result.decision !== expected.decision) throw new Error(`${fixture.id}: decision ${result.decision}, expected ${expected.decision}`);
    if (proposalStatus !== expected.proposal) throw new Error(`${fixture.id}: proposal ${proposalStatus}, expected ${expected.proposal}`);
    if (result.proposal && result.proposal.reviewRequired !== true) throw new Error(`${fixture.id}: live evaluator route requires teacher review`);
    if (expected.independenceMode && result.proposal?.independenceMode !== expected.independenceMode) {
      throw new Error(`${fixture.id}: independenceMode ${result.proposal?.independenceMode}, expected ${expected.independenceMode}`);
    }
    for (const reason of expected.reasonIncludes || []) {
      if (!result.reasons.includes(reason)) throw new Error(`${fixture.id}: expected reason ${reason}`);
    }
    rows.push({
      id: fixture.id,
      creationMode: fixture.authoring.creationMode,
      mathStatus,
      contextStatus,
      decision: result.decision,
      proposal: proposalStatus,
      independenceMode: result.proposal?.independenceMode || null,
      score: result.proposal?.suggestedScore ?? null,
      reviewed: fixture.review.status === 'APPROVED'
    });
  }

  const count = predicate => rows.filter(predicate).length;
  return {
    inventory,
    metrics: {
      evaluated: rows.length,
      proposals: count(row => row.proposal !== 'ABSENT'),
      abstentions: count(row => row.proposal === 'ABSENT'),
      verifiedMath: count(row => row.mathStatus === 'VERIFIED'),
      inconsistentMath: count(row => row.mathStatus === 'INCONSISTENT'),
      unverifiableMath: count(row => row.mathStatus === 'UNVERIFIABLE'),
      missingContext: count(row => row.contextStatus === 'MISSING'),
      conflictingContext: count(row => row.contextStatus === 'CONFLICT'),
      automaticPublications: count(row => row.decision === 'AUTO_PUBLISHED'),
      humanReviewed: count(row => row.reviewed)
    },
    byCreationMode: Object.fromEntries(inventory.creationModes.map(mode => [mode, {
      cases: count(row => row.creationMode === mode),
      proposals: count(row => row.creationMode === mode && row.proposal !== 'ABSENT'),
      abstentions: count(row => row.creationMode === mode && row.proposal === 'ABSENT')
    }])),
    rows
  };
}
