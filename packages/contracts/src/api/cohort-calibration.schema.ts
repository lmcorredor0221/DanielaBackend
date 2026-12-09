import { z } from 'zod';
import { CohortCalibrationPolicySchema } from '../cohort-calibration.js';

const Id = z.string().trim().min(1).max(128);
const Hash = z.string().regex(/^[a-f0-9]{64}$/i);
const Score = z.union([z.number().finite(), z.string().trim().regex(/^(?:0|[1-9]\d*)(?:\.\d{1,4})?$/)]);

export const CohortCalibrationParametersSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('POSITIVE_DELTA'), delta: Score }).strict(),
  z.object({ mode: z.literal('TARGET_MEAN'), targetMean: Score }).strict()
]);

export const CohortAnalyticsQuerySchema = z.object({ assignmentId: Id }).strict();

export const CohortCalibrationPreviewSchema = {
  body: z.object({ assignmentId: Id, parameters: CohortCalibrationParametersSchema }).strict()
};

export const CohortCalibrationApplySchema = {
  body: z.object({
    assignmentId: Id,
    parameters: CohortCalibrationParametersSchema,
    expectedSnapshotHash: Hash,
    policyRevision: z.number().int().positive(),
    reason: z.string().trim().min(5).max(4000),
    requestKey: Id
  }).strict()
};

export const CohortCalibrationRevertSchema = {
  body: z.object({
    expectedSnapshotHash: Hash,
    policyRevision: z.number().int().positive(),
    reason: z.string().trim().min(5).max(4000),
    requestKey: Id
  }).strict()
};

export const CohortCalibrationRevertPreviewSchema = {
  body: z.object({}).strict().optional()
};

export const CohortPolicyUpdateSchema = {
  body: z.object({
    expectedRevision: z.number().int().min(0),
    policy: CohortCalibrationPolicySchema
  }).strict()
};

export const CohortCalibrationHistoryQuerySchema = z.object({
  assignmentId: Id,
  cursor: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  requestKey: Id.optional()
}).strict();

export const CohortCalibrationApplyParamsSchema = z.object({ sectionId: Id }).strict();
export const CohortCalibrationRevertParamsSchema = z.object({ calibrationId: Id }).strict();

