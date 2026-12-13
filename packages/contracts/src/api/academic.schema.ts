import { z } from 'zod';

const FacultyBodySchema = z.object({
  id: z.string().trim().min(1).max(64).optional(),
  code: z.string().trim().min(2).max(32).regex(/^[A-Za-z0-9_-]+$/),
  name: z.string().trim().min(2).max(255)
}).strict();

export const FacultyCreateSchema = { body: FacultyBodySchema };
export const FacultyUpdateSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: FacultyBodySchema.omit({ id: true })
};

export const PeriodCreateSchema = {
  body: z.object({
    id: z.string().trim().min(1).max(64).optional(),
    name: z.string().trim().min(1, 'El nombre del periodo es obligatorio (ej: 2027-1)').max(64),
    current: z.boolean().optional(),
    startDate: z.number().finite().optional(),
    endDate: z.number().finite().optional()
  }).strict()
};

export const SubjectCreateSchema = {
  body: z.object({
    id: z.string().optional(),
    code: z.string().min(1, 'El código de la materia es obligatorio'),
    name: z.string().min(1, 'El nombre de la materia es obligatorio'),
    facultyId: z.string().optional(),
    credits: z.number().int().min(1).max(20).optional(),
    gradeLevel: z.string().trim().min(1).max(100).nullable().optional(),
    defaultSectionCapacity: z.number().int().min(1).max(1000).nullable().optional()
  })
};

export const SubjectUpdateSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    code: z.string().trim().min(1).max(32),
    name: z.string().trim().min(1).max(255),
    facultyId: z.string().trim().min(1).max(64),
    credits: z.number().int().min(1).max(20),
    gradeLevel: z.string().trim().min(1).max(100).nullable().optional(),
    defaultSectionCapacity: z.number().int().min(1).max(1000).nullable().optional()
  }).strict()
};

export const SectionCreateSchema = {
  body: z.object({
    id: z.string().trim().min(1).max(64).optional(),
    subjectId: z.string().trim().min(1).max(64),
    groupName: z.string().trim().min(1, 'El grupo o paralelo es obligatorio (ej: 10A, Grupo 1)').max(32),
    periodId: z.string().trim().min(1).max(64).optional(),
    teacherId: z.string().trim().min(1).max(64).optional().nullable(),
    capacity: z.number().int().min(1).max(1000).optional(),
    schedule: z.record(z.any()).optional(),
    offeringId: z.string().trim().min(1).max(64).optional().nullable(),
    expectedOfferingRevision: z.number().int().min(1).optional()
  }).strict()
};

export const SectionUpdateSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    subjectId: z.string().min(1),
    groupName: z.string().trim().min(1).max(32),
    periodId: z.string().min(1),
    teacherId: z.string().nullable(),
    capacity: z.number().int().min(1).max(1000),
    schedule: z.record(z.any()),
    offeringId: z.string().trim().min(1).max(64).nullable().optional(),
    expectedOfferingRevision: z.number().int().min(1).optional()
  }).strict()
};

export const SectionDeleteSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({ expectedOfferingRevision: z.number().int().min(1).optional() }).strict().optional()
};

export const SectionAssignTeacherSchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    teacherId: z.string().min(1, 'El ID del docente es obligatorio').nullable(),
    expectedOfferingRevision: z.number().int().min(1).optional()
  })
};

export const HistoricalSectionAccessSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    teacherId: z.string().trim().min(1).max(64),
    validFrom: z.number().int().positive(),
    validTo: z.number().int().positive(),
    reason: z.string().trim().min(10).max(1000),
    expectedRevision: z.number().int().min(0)
  }).strict().refine(value => value.validTo > value.validFrom, { message: 'El fin del rango debe ser posterior al inicio.' })
};

export const HistoricalSectionAccessRevokeSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64), grantId: z.string().trim().min(1).max(64) }),
  body: z.object({
    reason: z.string().trim().min(10).max(1000),
    expectedRevision: z.number().int().min(0)
  }).strict()
};

export const EnrollmentCreateSchema = {
  body: z.object({
    id: z.string().trim().min(1).max(64).optional(),
    studentId: z.string().trim().min(1, 'El ID del estudiante es obligatorio').max(64),
    subjectId: z.string().trim().min(1, 'El ID de la materia es obligatorio').max(64),
    sectionId: z.string().trim().min(1).max(64).optional().nullable(),
    offeringId: z.string().trim().min(1).max(64).optional().nullable(),
    expectedOfferingRevision: z.number().int().min(1).optional()
  }).strict()
};

export const EnrollmentAssignSectionSchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    sectionId: z.string().min(1, 'El ID de la sección es obligatorio').nullable(),
    expectedOfferingRevision: z.number().int().min(1).optional()
  })
};

export const SubjectOfferingCreateSchema = {
  body: z.object({
    id: z.string().trim().min(1).max(64).optional(),
    subjectId: z.string().trim().min(1).max(64),
    periodId: z.string().trim().min(1).max(64),
    sourceOfferingId: z.string().trim().min(1).max(64).nullable().optional()
  }).strict()
};

export const SubjectOfferingPatchSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    status: z.enum(['PREPARING', 'CLOSED', 'ARCHIVED']),
    expectedRevision: z.number().int().min(1)
  }).strict()
};

export const SubjectOfferingListSchema = {
  query: z.object({
    subjectId: z.string().trim().min(1).max(64).optional(),
    periodId: z.string().trim().min(1).max(64).optional()
  }).strict()
};

export const CompetencyCreateSchema = {
  body: z.object({
    id: z.string().optional(),
    subjectId: z.string().min(1, 'El ID de la materia es obligatorio'),
    name: z.string().min(1, 'El nombre de la competencia es obligatorio'),
    description: z.string().optional()
  })
};

export const CurriculumEntrySchema = {
  params: z.object({ id: z.string().min(1).max(64), kind: z.enum(['concepts', 'objectives', 'criteria']) }),
  body: z.object({
    offeringId: z.string().trim().min(1).max(80).optional(),
    offeringMode: z.enum(['LEGACY', 'PREPARING', 'ACTIVE']).optional(),
    id: z.string().min(1).max(64).optional(),
    competencyIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
    conceptIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
    objectiveIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
    contextConceptIds: z.array(z.string().trim().min(1).max(64)).max(60).optional(),
    expectedRevision: z.number().int().min(0).optional(),
    text: z.string().trim().min(1).max(4000),
    description: z.string().max(12000).optional(),
  }).strict()
};

export const CurriculumCompetencyCreateSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    offeringId: z.string().trim().min(1).max(80).optional(),
    offeringMode: z.enum(['LEGACY', 'PREPARING', 'ACTIVE']).optional(),
    id: z.string().trim().min(1).max(64).optional(),
    name: z.string().trim().min(1).max(255),
    description: z.string().max(12000).optional()
  }).strict()
};

export const CurriculumEntryDeleteSchema = {
  params: z.object({
    id: z.string().trim().min(1).max(64),
    kind: z.enum(['competencies', 'concepts', 'objectives', 'criteria']),
    entryId: z.string().trim().min(1).max(64)
  }),
  query: z.object({
    offeringId: z.string().trim().min(1).max(80).optional(),
    offeringMode: z.enum(['LEGACY', 'PREPARING', 'ACTIVE']).optional()
  }).strict()
};

export const CurriculumCompetencyUpdateSchema = {
  params: CurriculumCompetencyCreateSchema.params.extend({ entryId: z.string().trim().min(1).max(64) }),
  body: CurriculumCompetencyCreateSchema.body.omit({ id: true })
};

export const CurriculumEntryUpdateSchema = {
  params: CurriculumEntrySchema.params.extend({ entryId: z.string().trim().min(1).max(64) }),
  body: CurriculumEntrySchema.body.omit({ id: true }).extend({ expectedRevision: z.number().int().min(0) })
};

export const CurriculumScopeQuerySchema = z.object({
  offeringId: z.string().trim().min(1).max(80).optional(),
  offeringMode: z.enum(['LEGACY', 'PREPARING', 'ACTIVE']).optional()
}).strict();

const CurriculumProposalEvidenceSchema = z.object({
  origin: z.enum(['EXPLICIT', 'INFERRED']),
  evidence: z.string().trim().min(1).max(600),
  confidence: z.number().min(0).max(1)
}).strict();

export const CurriculumCatalogProposalSchema = z.object({
  summary: z.string().trim().max(2000).default(''),
  competencies: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(12000).default(''),
    ...CurriculumProposalEvidenceSchema.shape
  }).strict()).max(40).default([]),
  concepts: z.array(z.object({
    name: z.string().trim().min(1).max(255),
    description: z.string().trim().max(12000).default(''),
    competencyNames: z.array(z.string().trim().min(1).max(255)).max(40).default([]),
    ...CurriculumProposalEvidenceSchema.shape
  }).strict()).max(120).default([]),
  objectives: z.array(z.object({
    text: z.string().trim().min(1).max(4000),
    competencyNames: z.array(z.string().trim().min(1).max(255)).max(40).default([]),
    conceptNames: z.array(z.string().trim().min(1).max(255)).max(120).default([]),
    ...CurriculumProposalEvidenceSchema.shape
  }).strict()).max(80).default([]),
  criteria: z.array(z.object({
    text: z.string().trim().min(1).max(4000),
    competencyNames: z.array(z.string().trim().min(1).max(255)).max(40).default([]),
    objectiveTexts: z.array(z.string().trim().min(1).max(4000)).max(80).default([]),
    conceptNames: z.array(z.string().trim().min(1).max(255)).max(120).default([]),
    contextConceptNames: z.array(z.string().trim().min(1).max(255)).max(120).default([]),
    ...CurriculumProposalEvidenceSchema.shape
  }).strict()).max(80).default([]),
  additionalInformation: z.array(z.object({
    label: z.string().trim().min(1).max(255),
    text: z.string().trim().min(1).max(4000),
    ...CurriculumProposalEvidenceSchema.shape
  }).strict()).max(40).default([]),
  sources: z.array(z.object({
    citation: z.string().trim().min(1).max(2000),
    kind: z.enum(['BIBLIOGRAPHY','COURSE_DOCUMENT']),
    origin: z.literal('EXPLICIT'),
    evidence: z.string().trim().min(1).max(600),
    confidence: z.number().min(0).max(1)
  }).strict()).max(100).default([])
}).strict();

const CurriculumCatalogImportItemSchema = z.object({
  clientKey: z.string().trim().min(1).max(64),
  competencyRefs: z.array(z.string().trim().min(1).max(96)).max(40).default([]),
  conceptRefs: z.array(z.string().trim().min(1).max(96)).max(120).default([]),
  objectiveRefs: z.array(z.string().trim().min(1).max(96)).max(80).default([]),
  contextConceptRefs: z.array(z.string().trim().min(1).max(96)).max(120).default([]),
  text: z.string().trim().min(1).max(4000),
  description: z.string().trim().max(12000).optional(),
}).strict();

export const CurriculumCatalogImportSchema = {
  params: z.object({ id: z.string().trim().min(1).max(64) }),
  body: z.object({
    offeringId: z.string().trim().min(1).max(80).optional(),
    offeringMode: z.enum(['LEGACY', 'PREPARING', 'ACTIVE']).optional(),
    sourceFileId: z.string().trim().min(1).max(64).optional(),
    competencies: z.array(z.object({
      clientKey: z.string().trim().min(1).max(64),
      name: z.string().trim().min(1).max(255),
      description: z.string().trim().max(12000).default('')
    }).strict()).max(40).default([]),
    concepts: z.array(CurriculumCatalogImportItemSchema).max(120).default([]),
    objectives: z.array(CurriculumCatalogImportItemSchema.omit({ description: true })).max(80).default([]),
    criteria: z.array(CurriculumCatalogImportItemSchema.omit({ description: true })).max(80).default([]),
    sources: z.array(z.object({
      kind: z.enum(['BIBLIOGRAPHY','COURSE_DOCUMENT']),
      citation: z.string().trim().min(1).max(2000),
      evidence: z.string().trim().min(1).max(600),
      confidence: z.number().min(0).max(1)
    }).strict()).max(100).default([])
  }).strict().refine(value => value.competencies.length + value.concepts.length + value.objectives.length + value.criteria.length > 0, {
    message: 'La propuesta debe incluir al menos un elemento curricular.'
  })
};

export const UserCreateSchema = {
  body: z.object({
    id: z.string().optional(),
    name: z.string().min(1, 'El nombre es obligatorio'),
    email: z.string().trim().email('Correo electrónico inválido'),
    role: z.enum(['admin', 'docente', 'estudiante', 'ADMIN', 'TEACHER', 'STUDENT']),
    provider: z.string().optional()
  })
};

export const UserUpdateRoleSchema = {
  params: z.object({
    id: z.string()
  }),
  body: z.object({
    role: z.enum(['admin', 'docente', 'estudiante', 'ADMIN', 'TEACHER', 'STUDENT'])
  })
};
