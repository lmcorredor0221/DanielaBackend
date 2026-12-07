import { MathVerificationPolicySchema, MathVerificationSpecSchema } from '@plataforma/contracts';
import type { MathVerificationPolicy, MathVerificationSpec } from '@plataforma/contracts';
import { MathEvaluatorEngine, type MathVerificationTraceCollector } from './math-evaluator.js';

export type MathVerificationCapability = 'DISABLED' | 'READY' | 'MISSING_REFERENCE' | 'INVALID_POLICY' | 'INVALID_REFERENCE' | 'UNSUPPORTED_REFERENCE';
export type MathVerificationSource = 'EXPLICIT_POLICY' | 'EXPLICIT_SPEC' | 'LEGACY_INFERRED' | 'LEGACY_NONE';

export interface MathVerificationResolution {
  verificationMode: 'NONE' | 'DETERMINISTIC';
  normalizationMode: 'RULES_ONLY' | 'LLM_ASSISTED';
  source: MathVerificationSource;
  capability: MathVerificationCapability;
  spec?: MathVerificationSpec;
  reasons: string[];
  requiresReview: boolean;
}

const INVALID_REFERENCE_REASONS = new Set([
  'MATH_REFERENCE_MISSING', 'MATH_DERIVATIVE_REFERENCE_INVALID', 'MATH_INTEGRAL_REFERENCE_INVALID',
  'MATH_REFERENCE_CONSTANT_UNEXPECTED', 'MATH_NUMERIC_EXPECTED','MATH_EQUATION_REFERENCE_INVALID','MATH_QUANTITY_REFERENCE_INVALID',
  'MATH_SCALAR_REFERENCE_AMBIGUOUS_COLLECTION'
]);

/**
 * The single compatibility boundary for explicit and historical items.
 * A selected NONE is authoritative even when stale reference data remains.
 */
export function resolveMathVerification(input: {
  policy?: unknown;
  spec?: unknown;
  expectedSolution?: unknown;
  traceCollector?: MathVerificationTraceCollector;
}): MathVerificationResolution {
  const trace = input.traceCollector;
  trace?.record({stage:'reference',event:'REFERENCE_VALIDATION_STARTED',data:{hasPolicy:input.policy!==undefined,
    hasSpec:input.spec!==undefined&&input.spec!==null,hasExpectedSolution:typeof input.expectedSolution==='string'&&Boolean(input.expectedSolution.trim())}});
  const resolution=resolveMathVerificationCore(input);
  trace?.record({stage:'reference',event:'REFERENCE_VALIDATION_FINISHED',data:{capability:resolution.capability,
    verificationMode:resolution.verificationMode,source:resolution.source,reasons:[...resolution.reasons]}});
  return resolution;
}

function resolveMathVerificationCore(input: {
  policy?: unknown;
  spec?: unknown;
  expectedSolution?: unknown;
  traceCollector?: MathVerificationTraceCollector;
}): MathVerificationResolution {
  const hasPolicy = input.policy !== undefined;
  if (hasPolicy) {
    const parsedPolicy = MathVerificationPolicySchema.safeParse(input.policy);
    if (!parsedPolicy.success) return {
      verificationMode: 'DETERMINISTIC', normalizationMode: 'RULES_ONLY', source: 'EXPLICIT_POLICY',
      capability: 'INVALID_POLICY', reasons: ['MATH_POLICY_INVALID'], requiresReview: true
    };
    const policy = parsedPolicy.data;
    if (policy.verificationMode === 'NONE') return {
      verificationMode: 'NONE', normalizationMode: policy.normalizationMode,
      source: 'EXPLICIT_POLICY', capability: 'DISABLED', reasons: [], requiresReview: false
    };
    const selected = input.spec !== undefined && input.spec !== null
      ? input.spec : MathEvaluatorEngine.inferVerificationSpec(typeof input.expectedSolution === 'string' ? input.expectedSolution : undefined);
    if (!selected) return {
      verificationMode: 'DETERMINISTIC', normalizationMode: policy.normalizationMode,
      source: 'EXPLICIT_POLICY', capability: 'MISSING_REFERENCE', reasons: ['MATH_REFERENCE_MISSING'], requiresReview: true
    };
    return validateReference(selected, 'EXPLICIT_POLICY', policy.normalizationMode,input.traceCollector);
  }

  if (input.spec !== undefined && input.spec !== null) return validateReference(input.spec, 'EXPLICIT_SPEC', 'RULES_ONLY',input.traceCollector);
  const inferred = MathEvaluatorEngine.inferVerificationSpec(typeof input.expectedSolution === 'string' ? input.expectedSolution : undefined);
  if (!inferred) return {
    verificationMode: 'NONE', normalizationMode: 'RULES_ONLY', source: 'LEGACY_NONE',
    capability: 'DISABLED', reasons: [], requiresReview: false
  };
  return validateReference(inferred, 'LEGACY_INFERRED', 'RULES_ONLY',input.traceCollector);
}

function validateReference(value: unknown, source: MathVerificationSource, normalizationMode: MathVerificationResolution['normalizationMode'],
  trace?:MathVerificationTraceCollector): MathVerificationResolution {
  const parsed = MathVerificationSpecSchema.safeParse(value);
  if (!parsed.success) {
    trace?.record({stage:'reference',event:'REFERENCE_SCHEMA_REJECTED',data:{issueCount:parsed.error.issues.length,
      issues:parsed.error.issues.slice(0,16).map(issue=>({path:issue.path.map(String),code:issue.code}))}});
    return {
    verificationMode: 'DETERMINISTIC', normalizationMode, source, capability: 'INVALID_REFERENCE',
    reasons: ['MATH_REFERENCE_INVALID'], requiresReview: true
    };
  }
  const spec = parsed.data;
  const synthesizedIntegrationConstant=spec.kind === 'INTEGRAL'&&spec.requireIntegrationConstant===true
    && !MathEvaluatorEngine.hasConstantOfIntegration(spec.expectedExpression)
    ;
  const referenceAnswer = synthesizedIntegrationConstant
    ? `${spec.expectedExpression} + C` : spec.kind==='QUANTITY' ? `${spec.expectedExpression} ${spec.unit||''}` : spec.expectedExpression;
  trace?.record({stage:'reference',event:'REFERENCE_VALIDATION_INPUT_PREPARED',data:{specKind:spec.kind,referenceLength:referenceAnswer.length,
    synthesizedIntegrationConstant,unitIncluded:spec.kind==='QUANTITY'&&Boolean(spec.unit)}});
  const check = MathEvaluatorEngine.verifyResponse(referenceAnswer, spec,trace);
  if (check.status === 'VERIFIED') return {
    verificationMode: 'DETERMINISTIC', normalizationMode, source, capability: 'READY', spec, reasons: [], requiresReview: false
  };
  const invalidReference = check.status === 'INCONSISTENT' || check.reasons.some(reason => INVALID_REFERENCE_REASONS.has(reason));
  return {
    verificationMode: 'DETERMINISTIC', normalizationMode, source,
    capability: invalidReference ? 'INVALID_REFERENCE' : 'UNSUPPORTED_REFERENCE', spec,
    reasons: invalidReference ? ['MATH_REFERENCE_INVALID', ...check.reasons] : ['MATH_REFERENCE_UNSUPPORTED', ...check.reasons],
    requiresReview: true
  };
}
