import { z } from 'zod';

const IdSchema = z.string().trim().min(1).max(128);
const RoleSchema = z.enum(['docente', 'estudiante']);

export const RosterImportOptionsSchema = z.object({
  tenantId: IdSchema,
  offeringId: IdSchema,
  expectedOfferingRevision: z.number().int().min(1),
  defaultRole: RoleSchema.default('estudiante'),
  groupRoleMappings: z.record(z.string().trim().min(1), RoleSchema).default({})
}).strict();

/** Parsed, bounded CSV row. Email validity and catalog resolution are row outcomes. */
export const RosterImportPlannerRowInputSchema = z.object({
  rowNumber: z.number().int().min(2),
  email: z.string().trim().min(1).max(320),
  name: z.string().trim().min(1).max(255),
  role: z.string().trim().max(64).optional(),
  ssoGroups: z.union([z.string().max(2048), z.array(z.string().max(256)).max(32)]).optional(),
  subjectCode: z.string().trim().max(64).optional(),
  sectionId: IdSchema.optional(),
  /** Legacy alias: resolved only inside the selected offering. */
  sectionCode: z.string().trim().max(64).optional()
}).strict();

export const RosterImportRowActionSchema = z.object({
  type: z.enum(['CREATE_USER', 'ENROLL_STUDENT', 'ASSIGN_TEACHER', 'NOOP']),
  email: z.string().email(),
  name: z.string().trim().min(1).max(255).optional(),
  role: RoleSchema.optional(),
  sectionId: IdSchema.nullable().optional(),
  expectedOfferingRevision: z.number().int().min(1).optional()
}).strict().superRefine((action, context) => {
  if (action.type === 'CREATE_USER' && (!action.name || !action.role)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'CREATE_USER requiere nombre y rol.' });
  }
  if (action.type === 'ENROLL_STUDENT' && (action.sectionId === undefined || !action.expectedOfferingRevision)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'La matrícula requiere sección nullable explícita y revisión esperada.' });
  }
  if (action.type === 'ENROLL_STUDENT' && action.role !== 'estudiante') {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'ENROLL_STUDENT requiere rol estudiante.' });
  }
  if (action.type === 'ASSIGN_TEACHER' && (!action.sectionId || !action.expectedOfferingRevision)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'La asignación docente requiere sección y revisión esperada.' });
  }
  if (action.type === 'ASSIGN_TEACHER' && action.role !== 'docente') {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'ASSIGN_TEACHER requiere rol docente.' });
  }
});

export const RosterImportConflictSchema = z.object({
  code: z.enum([
    'INVALID_ROW', 'INVALID_EMAIL', 'INVALID_ROLE', 'ADMIN_ROLE_FORBIDDEN', 'ROLE_CONFLICT', 'USER_INACTIVE',
    'DUPLICATE_EMAIL_CONFLICT', 'SUBJECT_MISMATCH', 'SECTION_NOT_FOUND',
    'SECTION_AMBIGUOUS', 'SECTION_REFERENCE_MISMATCH', 'MULTIPLE_SECTIONS_PER_OFFERING',
    'TEACHER_ALREADY_ASSIGNED', 'CAPACITY_EXCEEDED', 'ENROLLMENT_CONFLICT'
  ]),
  message: z.string().trim().min(1).max(500)
}).strict();

export const RosterImportRowPlanSchema = z.object({
  rowNumber: z.number().int().min(2),
  email: z.string().trim().max(320),
  outcome: z.enum(['READY', 'NOOP', 'CONFLICT']),
  actions: z.array(RosterImportRowActionSchema).max(3),
  conflicts: z.array(RosterImportConflictSchema).max(8),
  duplicateOfRow: z.number().int().min(2).optional(),
  expectedOfferingRevision: z.number().int().min(1)
}).strict().superRefine((plan, context) => {
  if (plan.outcome === 'CONFLICT' && (plan.actions.length > 0 || plan.conflicts.length === 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Un conflicto no puede tener acciones aplicables y requiere motivo.' });
  }
  if (plan.outcome === 'NOOP' && (plan.actions.length !== 1 || plan.actions[0]?.type !== 'NOOP' || plan.conflicts.length > 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'NOOP requiere una acción NOOP sin conflictos.' });
  }
  if (plan.outcome === 'READY' && (plan.actions.length === 0 || plan.actions.some(action => action.type === 'NOOP') || plan.conflicts.length > 0)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'READY requiere acciones aplicables y sin conflictos.' });
  }
  if (plan.duplicateOfRow !== undefined && plan.outcome !== 'NOOP') {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Una fila duplicada debe ser NOOP.' });
  }
});

export const RosterImportPreviewRequestSchema = z.object({
  requestId: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/),
  offeringId: IdSchema,
  expectedOfferingRevision: z.number().int().min(1),
  csvContent: z.string().min(1).max(5 * 1024 * 1024),
  delimiter: z.enum([',', ';', '\t']).default(','),
  defaultRole: RoleSchema.default('estudiante'),
  groupRoleMappings: z.record(z.string().trim().min(1).max(128), RoleSchema).default({})
}).strict();

export const RosterImportPreviewCountsSchema = z.object({
  totalRows: z.number().int().nonnegative(),
  readyRows: z.number().int().nonnegative(),
  noOpRows: z.number().int().nonnegative(),
  conflictRows: z.number().int().nonnegative(),
  userCreates: z.number().int().nonnegative(),
  enrollments: z.number().int().nonnegative(),
  teacherAssignments: z.number().int().nonnegative()
}).strict();

export const RosterImportPreviewReceiptSchema = z.object({
  id: IdSchema,
  requestId: z.string().trim().min(8).max(128),
  status: z.enum(['PREVIEW_READY', 'QUEUED', 'RUNNING', 'PARTIAL', 'COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED']),
  leaseGeneration: z.number().int().nonnegative().default(0),
  offeringId: IdSchema,
  offeringRevision: z.number().int().min(1),
  counts: RosterImportPreviewCountsSchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
  piiExpiresAt: z.number().int().nonnegative(),
  rowsAvailable: z.boolean()
}).strict();

export const RosterImportPreviewRowsSchema = z.object({
  job: RosterImportPreviewReceiptSchema,
  rows: z.array(RosterImportRowPlanSchema).max(100),
  nextCursor: z.number().int().min(2).nullable()
}).strict();

export const RosterImportPreviewListSchema = z.object({
  jobs: z.array(RosterImportPreviewReceiptSchema).max(100),
  nextCursor: z.string().max(256).nullable()
}).strict();

const RosterImportIdempotencyKeySchema = z.string().trim().min(16).max(128).regex(/^[A-Za-z0-9_.:-]+$/);

export const RosterImportApplyRequestSchema = z.object({
  idempotencyKey: RosterImportIdempotencyKeySchema,
  expectedOfferingRevision: z.number().int().min(1)
}).strict();

export const RosterImportCancelRequestSchema = z.object({
  idempotencyKey: RosterImportIdempotencyKeySchema,
  expectedLeaseGeneration: z.number().int().nonnegative(),
  reason: z.enum(['USER_REQUESTED', 'WRONG_FILE', 'WRONG_PERIOD', 'OTHER']).optional()
}).strict();

export const RosterImportRetryRequestSchema = z.object({
  idempotencyKey: RosterImportIdempotencyKeySchema,
  expectedLeaseGeneration: z.number().int().nonnegative()
}).strict();

export const RosterImportExecutionJobSchema = z.object({
  id: IdSchema,
  status: z.enum(['PREVIEW_READY', 'QUEUED', 'RUNNING', 'PARTIAL', 'COMPLETED', 'CANCELLED', 'FAILED', 'EXPIRED']),
  leaseGeneration: z.number().int().nonnegative(),
  nextRowNumber: z.number().int().min(2),
  totalRows: z.number().int().nonnegative(),
  failureCode: z.string().trim().max(64).nullable(),
  retryable: z.boolean()
}).strict();

export const RosterImportOperationSuccessSchema = z.object({
  success: z.literal(true),
  job: RosterImportExecutionJobSchema
}).strict();

export const RosterImportOperationFailureSchema = z.object({
  success: z.literal(false),
  code: z.string().trim().min(1).max(64),
  message: z.string().trim().min(1).max(500),
  job: RosterImportExecutionJobSchema.optional()
}).strict();

export const RosterImportOperationResponseSchema = z.union([
  RosterImportOperationSuccessSchema,
  RosterImportOperationFailureSchema
]);

export type RosterImportOptions = z.infer<typeof RosterImportOptionsSchema>;
export type RosterImportPlannerRowInput = z.infer<typeof RosterImportPlannerRowInputSchema>;
export type RosterImportRowPlan = z.infer<typeof RosterImportRowPlanSchema>;
export type RosterImportPreviewRequest = z.infer<typeof RosterImportPreviewRequestSchema>;
export type RosterImportPreviewCounts = z.infer<typeof RosterImportPreviewCountsSchema>;
export type RosterImportPreviewReceipt = z.infer<typeof RosterImportPreviewReceiptSchema>;
export type RosterImportOperationResponse = z.infer<typeof RosterImportOperationResponseSchema>;
