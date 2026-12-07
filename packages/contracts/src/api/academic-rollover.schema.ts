import { z } from 'zod';

const IdSchema = z.string().trim().min(1).max(64);
const Sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);

export const RolloverResourceTypeSchema = z.enum([
  'COMPETENCY', 'CONCEPT', 'LEARNING_OBJECTIVE', 'ACHIEVEMENT_CRITERION',
  'WORKSHOP', 'WORKSHOP_DRAFT', 'TUTOR_PROFILE', 'KNOWLEDGE_BINDING', 'SECTION'
]);

export const RolloverSelectionSchema = z.object({
  curriculum: z.boolean(),
  publishedWorkshops: z.boolean(),
  tutorProfiles: z.boolean(),
  knowledgeBindings: z.boolean(),
  drafts: z.boolean().default(false),
  sections: z.boolean().default(false)
}).strict();

const RolloverSelectionInputSchema = z.object({
  curriculum: z.boolean().optional(),
  publishedWorkshops: z.boolean().optional(),
  tutorProfiles: z.boolean().optional(),
  knowledgeBindings: z.boolean().optional(),
  drafts: z.boolean().optional(),
  sections: z.boolean().optional()
}).strict();

export const RolloverPreviewSchema = z.object({
  requestId: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  sourceOfferingId: IdSchema,
  targetOfferingId: IdSchema,
  selection: RolloverSelectionInputSchema.optional()
}).strict();

const OfferingManifestSchema = z.object({
  id: IdSchema,
  subjectId: IdSchema,
  periodId: IdSchema,
  status: z.enum(['PREPARING', 'ACTIVE', 'CLOSED', 'ARCHIVED']),
  revision: z.number().int().positive()
}).strict();

export const ManifestSchema = z.object({
  schemaVersion: z.literal(1),
  sourceOffering: OfferingManifestSchema,
  targetOffering: OfferingManifestSchema,
  selection: RolloverSelectionSchema,
  counts: z.record(z.number().int().nonnegative()),
  omissions: z.array(z.object({
    resourceType: z.union([RolloverResourceTypeSchema, z.literal('ALL')]),
    reason: z.enum([
      'LEGACY_TEMPLATE', 'UNRESOLVED_SCOPE', 'RETIRED', 'NOT_PUBLISHED',
      'MISSING_VERSION', 'MISSING_SOURCE_HASH', 'NOT_ACTIVE', 'SELECTION_EXCLUDED'
    ]),
    count: z.number().int().positive()
  }).strict()),
  items: z.array(z.object({
    resourceType: RolloverResourceTypeSchema,
    sourceId: IdSchema,
    sourceRevision: z.string().max(128).nullable(),
    versionNumber: z.number().int().positive().nullable(),
    sourceHash: Sha256Schema
  }).strict()).max(5000)
}).strict();

export const ReceiptSchema = z.object({
  id: IdSchema,
  requestId: z.string().min(1).max(128),
  status: z.enum(['PREVIEWED', 'QUEUED', 'RUNNING', 'PARTIAL', 'COMPLETED', 'CANCELLED', 'FAILED']),
  revision: z.number().int().positive(),
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
  manifestHash: Sha256Schema,
  manifest: ManifestSchema,
  items: z.array(z.object({
    resourceType: RolloverResourceTypeSchema,
    sourceId: IdSchema,
    status: z.enum(['PLANNED', 'QUEUED', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED', 'CANCELLED']),
    targetId: IdSchema.nullable(),
    attempts: z.number().int().nonnegative(),
    errorCode: z.string().max(80).nullable()
  }).strict()),
  cancelRequested: z.boolean(),
  progress: z.object({
    total: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    pending: z.number().int().nonnegative(),
    cancelled: z.number().int().nonnegative(),
    retryable: z.number().int().nonnegative()
  }).strict()
}).strict();

export const RolloverPreviewResponseSchema = z.object({
  success: z.literal(true),
  preview: ReceiptSchema
}).strict();

export const RolloverCommandSchema = z.object({
  requestId: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
  expectedRevision: z.number().int().positive(),
  manifestHash: Sha256Schema
}).strict();

export const RolloverCancelSchema = RolloverCommandSchema.extend({
  reason: z.string().trim().min(3).max(500)
}).strict();

export const RolloverCommandResponseSchema = z.object({
  success: z.literal(true),
  operation: ReceiptSchema
}).strict();

export type RolloverPreviewRequest = z.infer<typeof RolloverPreviewSchema>;
export type RolloverSelection = z.infer<typeof RolloverSelectionSchema>;
export type RolloverResourceType = z.infer<typeof RolloverResourceTypeSchema>;
export type RolloverManifest = z.infer<typeof ManifestSchema>;
export type RolloverReceipt = z.infer<typeof ReceiptSchema>;
