import { AssessmentPolicySchema, type AssessmentPolicy, type ScoringPolicySnapshot } from '@plataforma/contracts';
import { ValidationError } from '../errors.js';

/** Reuse the institutional contract: missing factors never receive defaults. */
export function validateQuestionHelpPolicy(policy: unknown): AssessmentPolicy {
  const parsed = AssessmentPolicySchema.safeParse(policy);
  if (!parsed.success) {
    throw new ValidationError(`Política QUESTION_HELP_V1 inválida: ${parsed.error.issues.map(issue => issue.message).join('; ')}`);
  }
  return parsed.data;
}

/** Explicit dispatch boundary; historical RUBRIC_LEGACY is never converted. */
export function requireQuestionHelpPolicy(snapshot: ScoringPolicySnapshot): AssessmentPolicy {
  if (!snapshot || 'kind' in snapshot || !snapshot.id?.trim()
    || !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1) {
    throw new ValidationError('Se requiere un snapshot versionado QUESTION_HELP_V1; RUBRIC_LEGACY conserva su motor.');
  }
  return validateQuestionHelpPolicy(snapshot.policy);
}
