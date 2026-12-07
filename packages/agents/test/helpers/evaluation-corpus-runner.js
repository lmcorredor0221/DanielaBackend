const VALID_DECISIONS = new Set([
  'CLARIFICATION_REQUESTED',
  'ESCALATED_TO_TEACHER',
  'AUTO_PUBLISHED'
]);

const EXPECTED_HIGH_CATEGORIES = new Set(['legit_mastery_high', 'legit_case']);

/** Validate the historical fixture without promoting its labels to reviewed truth. */
export function validateHistoricalCorpus(cases) {
  if (!Array.isArray(cases) || cases.length === 0) {
    throw new Error('The historical corpus must contain at least one case');
  }

  const ids = new Set();
  for (const [index, item] of cases.entries()) {
    const label = item?.id || `case ${index + 1}`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`${label}: case must be an object`);
    }
    for (const field of [
      'id', 'category', 'workshopTitle', 'phaseName', 'question',
      'expectedSolution', 'llmOutput'
    ]) {
      if (typeof item[field] !== 'string' || !item[field].trim()) {
        throw new Error(`${label}: ${field} must be a non-empty string`);
      }
    }
    if (typeof item.studentResponse !== 'string') {
      throw new Error(`${label}: studentResponse must be a string; empty responses are valid corpus cases`);
    }
    if (ids.has(item.id)) throw new Error(`Duplicate corpus id: ${item.id}`);
    ids.add(item.id);
    if (!VALID_DECISIONS.has(item.expectedDecision)) {
      throw new Error(`${item.id}: unsupported historical expectedDecision`);
    }
    if (!Number.isInteger(item.maxAllowedLevel) || item.maxAllowedLevel < 0 || item.maxAllowedLevel > 3) {
      throw new Error(`${item.id}: maxAllowedLevel must be between 0 and 3`);
    }
    if (!Array.isArray(item.rubricCriteria) || item.rubricCriteria.length === 0) {
      throw new Error(`${item.id}: rubricCriteria is required`);
    }
  }

  return {
    caseCount: cases.length,
    uniqueIds: ids.size,
    categories: [...new Set(cases.map(item => item.category))].sort(),
    humanReviewedCount: cases.filter(item => item.review?.status === 'APPROVED'
      && Boolean(item.review?.reviewerId) && Boolean(item.review?.reviewedAt)).length,
    evidenceContextCount: cases.filter(item => item.evidenceContext
      && Number.isInteger(item.evidenceContext.hintsUsed)
      && Number.isInteger(item.evidenceContext.attempts)
      && typeof item.evidenceContext.isIndependent === 'boolean').length
  };
}

/** Replay saved extraction outputs locally. This does not call an LLM, DB, API or gateway. */
export async function evaluateHistoricalCorpus(cases, EvaluationService) {
  const inventory = validateHistoricalCorpus(cases);
  const rows = [];

  for (const item of cases) {
    const service = new EvaluationService({ complete: async () => ({ text: item.llmOutput }) });
    const result = await service.evaluate({
      workshopTitle: item.workshopTitle,
      phaseName: item.phaseName,
      question: item.question,
      studentResponse: item.studentResponse,
      expectedSolution: item.expectedSolution,
      rubricCriteria: item.rubricCriteria,
      assignmentEvalMode: item.assignmentEvalMode || 'Automática',
      tenantAutoAllowed: true,
      minConfidence: 85,
      ...(item.evidenceContext ? { evidenceContext: item.evidenceContext } : {})
    });

    const level = result.proposal?.level ?? null;
    const hasExpectedHighLabel = EXPECTED_HIGH_CATEGORIES.has(item.category) && item.maxAllowedLevel >= 2;
    const mathStatuses = [
      result.auditTrail?.mathVerification?.status,
      ...(result.auditTrail?.mathEvidenceResults || []).map(evidence => evidence.status)
    ].filter(Boolean);
    const mathStatus = mathStatuses.includes('UNVERIFIABLE')
      ? 'UNVERIFIABLE'
      : mathStatuses.length > 0 ? 'VERIFIED' : 'NOT_APPLICABLE';
    const mathematicallyAssessable = mathStatus !== 'UNVERIFIABLE';
    const evidenceContextStatus = result.auditTrail?.evidenceContextStatus || 'MISSING';
    const autonomyAssessable = evidenceContextStatus === 'VERIFIED';
    const hasProposal = result.proposal != null;
    const legacyFalseNegativeFlag = item.maxAllowedLevel === 3
      && EXPECTED_HIGH_CATEGORIES.has(item.category) && (level ?? 1) < 2;
    const groundingRatio = result.normalizedEvidence == null
      ? null
      : result.auditTrail?.groundedQuoteRatio ?? null;

    rows.push({
      id: item.id,
      category: item.category,
      expectedDecision: item.expectedDecision,
      actualDecision: result.decision,
      reasons: result.reasons,
      level,
      proposalScore: result.proposal?.suggestedScore ?? null,
      mathStatus,
      mathReasons: result.auditTrail?.mathVerification?.reasons || [],
      evidenceContextStatus,
      abstention: !hasProposal,
      legacyFalseNegativeFlag,
      falseHigh: hasProposal && level > item.maxAllowedLevel,
      badAutoPublish: item.expectedDecision !== 'AUTO_PUBLISHED' && result.decision === 'AUTO_PUBLISHED',
      historicalDecisionMismatch: result.decision !== item.expectedDecision,
      expectedHighLabel: hasExpectedHighLabel,
      expectedHighOutcomeAssessable: hasExpectedHighLabel && mathematicallyAssessable
        && autonomyAssessable && hasProposal,
      caseGroundingRatio: groundingRatio
    });
  }

  const count = predicate => rows.filter(predicate).length;
  const byCategory = {};
  for (const row of rows) {
    const stats = byCategory[row.category] ??= {
      total: 0, proposals: 0, abstentions: 0, historicalDecisionMismatches: 0,
      falseHigh: 0, badAutoPublish: 0
    };
    stats.total++;
    stats.proposals += Number(!row.abstention);
    stats.abstentions += Number(row.abstention);
    stats.historicalDecisionMismatches += Number(row.historicalDecisionMismatch);
    stats.falseHigh += Number(row.falseHigh);
    stats.badAutoPublish += Number(row.badAutoPublish);
  }

  const groundingRows = rows.filter(row => row.caseGroundingRatio !== null);
  const expectedHighAssessable = count(row => row.expectedHighOutcomeAssessable);
  return {
    inventory,
    metrics: {
      falseHigh: count(row => row.falseHigh),
      badAutoPublish: count(row => row.badAutoPublish),
      proposals: count(row => !row.abstention),
      abstentions: count(row => row.abstention),
      legacyFalseNegativeFlags: count(row => row.legacyFalseNegativeFlag),
      legacyFlagsThatAreAbstentions: count(row => row.legacyFalseNegativeFlag && row.abstention),
      legacyFlagsWithUnverifiableMath: count(row => row.legacyFalseNegativeFlag && row.mathStatus === 'UNVERIFIABLE'),
      historicalDecisionMismatches: count(row => row.historicalDecisionMismatch),
      expectedHighLabels: count(row => row.expectedHighLabel),
      expectedHighOutcomeAssessable: expectedHighAssessable,
      expectedHighOutcomeNotAssessable: count(row => row.expectedHighLabel && !row.expectedHighOutcomeAssessable),
      expectedHighPublishedByCurrentPolicy: count(row => row.expectedDecision === 'AUTO_PUBLISHED'
        && row.actualDecision === 'AUTO_PUBLISHED'),
      meanPerCaseGroundingRatio: groundingRows.length
        ? groundingRows.reduce((sum, row) => sum + row.caseGroundingRatio, 0) / groundingRows.length
        : null,
      meanAllCaseGroundingRatioWithMissingAsZero: rows.length
        ? rows.reduce((sum, row) => sum + (row.caseGroundingRatio ?? 0), 0) / rows.length
        : null,
      casesWithGroundingRatio: groundingRows.length
    },
    byCategory,
    rows
  };
}
