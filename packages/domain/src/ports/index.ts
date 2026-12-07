import type { Tenant } from '../tenant/tenant.entity.js';
import type { User } from '../identity/user.entity.js';
import type { AcademicPeriod } from '../academic/academic-period.entity.js';
import type { Subject } from '../academic/subject.entity.js';
import type { ClassSection } from '../academic/class-section.entity.js';
import type { Enrollment } from '../academic/enrollment.entity.js';
import type { Competency } from '../pedagogy/competency.entity.js';
import type { Workshop } from '../pedagogy/workshop.entity.js';
import type { WorkshopAssignment } from '../pedagogy/workshop-assignment.entity.js';
import type { LearningSession } from '../runtime/learning-session.entity.js';
import type { EvidenceRecord } from '../assessment/evidence.entity.js';
import type { FinalEvaluation } from '../assessment/final-evaluation.entity.js';
import type { LearningProfile } from '../profile/learning-profile.entity.js';
import type { GradeDto, KnowledgeSourceDto } from '@plataforma/contracts';

export type { AuditRepository } from '../audit/audit-logger.js';

export interface TenantRepository {
  findById(id: string): Promise<Tenant | null>;
  findBySlug(slug: string): Promise<Tenant | null>;
  save(tenant: Tenant): Promise<void>;
  list(): Promise<Tenant[]>;
}

/** Repository boundary for globally administered, tenant-scoped AI and auth settings. */
export interface PlatformTenantSettingsRepository {
  getAiConfig(actorId: string, tenantId: string): Promise<Record<string, unknown>>;
  updateAiConfig(input: { actorId: string; tenantId: string; expectedVersion: number; configId: string; patch: Record<string, unknown>; now: number }): Promise<Record<string, unknown>>;
  getAuthSettings(actorId: string, tenantId: string): Promise<Record<string, unknown>>;
  upsertAuthProvider(input: { actorId: string; tenantId: string; providerId: string; expectedVersion: number; provider: Record<string, unknown>; now: number }): Promise<Record<string, unknown>>;
  updateAuthPolicy(input: { actorId: string; tenantId: string; expectedVersion: number; mode: string; providerId?: string; now: number }): Promise<Record<string, unknown>>;
  updatePocAccessPolicy(input: { actorId: string; tenantId: string; expectedVersion: number; pocAccess: Record<string, unknown>; now: number }): Promise<Record<string, unknown>>;
  recordAuthProviderValidation(input: { actorId: string; tenantId: string; providerId: string; expectedVersion: number; status: string; now: number }): Promise<Record<string, unknown>>;
}

export interface UserRepository {
  findById(tenantId: string, id: string): Promise<User | null>;
  findByEmail(tenantId: string, email: string): Promise<User | null>;
  save(user: User): Promise<void>;
  listByTenant(tenantId: string): Promise<User[]>;
}

export interface AcademicRepository {
  // Periodos
  findPeriodById(tenantId: string, id: string): Promise<AcademicPeriod | null>;
  savePeriod(period: AcademicPeriod): Promise<void>;
  listPeriods(tenantId: string): Promise<AcademicPeriod[]>;

  // Materias (Subjects)
  findSubjectById(tenantId: string, id: string): Promise<Subject | null>;
  saveSubject(subject: Subject): Promise<void>;
  listSubjects(tenantId: string): Promise<Subject[]>;

  // Secciones
  findSectionById(tenantId: string, id: string): Promise<ClassSection | null>;
  saveSection(section: ClassSection): Promise<void>;
  listSectionsBySubject(tenantId: string, subjectId: string, offering?: { offeringId: string | null }): Promise<ClassSection[]>;

  // Matrículas
  saveEnrollment(enrollment: Enrollment): Promise<void>;
  listEnrollmentsByStudent(tenantId: string, studentId: string, offering?: { offeringId: string | null }): Promise<Enrollment[]>;

  // Competencias
  saveCompetency(competency: Competency): Promise<void>;
  listCompetenciesBySubject(
    tenantId: string,
    subjectId: string,
    scope?: { offeringId: string | null }
  ): Promise<Competency[]>;
}

/* ------------------------------------------------------------------ */
/* Lote 2 de Repositorios de Dominio (T042)                           */
/* ------------------------------------------------------------------ */

export interface WorkshopDraftRecord {
  id: string;
  tenantId: string;
  teacherId: string;
  subjectId: string;
  title?: string;
  publication?:Record<string,any>;
  config: Record<string, any>;
  version?: number;
  createdAt?: number;
  updatedAt: number;
}

export interface WorkshopVersionRecord {
  id: string;
  workshopId: string;
  tenantId: string;
  versionNumber: number;
  createdAt: number;
  createdById: string;
  changeNote: string;
  config: Record<string, any>;
  tutorPromptSpec: string;
  evaluatorPromptSpec: string;
  contentHash?: string;
}

export interface WorkshopRepository {
  findById(tenantId: string, id: string): Promise<Workshop | null>;
  save(workshop: Workshop): Promise<void>;
  listBySubject(tenantId: string, subjectId: string): Promise<Workshop[]>;

  // Borradores
  saveDraft(draft: WorkshopDraftRecord): Promise<void>;
  findDraftById(tenantId: string, id: string): Promise<WorkshopDraftRecord | null>;
  listDraftsByTeacher(tenantId: string, teacherId: string): Promise<WorkshopDraftRecord[]>;

  // Versiones inmutables con hash
  saveVersion(version: WorkshopVersionRecord): Promise<void>;
  findVersion(tenantId: string, workshopId: string, versionNumber: number): Promise<WorkshopVersionRecord | null>;
  listVersions(tenantId: string, workshopId: string): Promise<WorkshopVersionRecord[]>;
}

export interface AssignmentRepository {
  findById(tenantId: string, id: string): Promise<WorkshopAssignment | null>;
  save(assignment: WorkshopAssignment): Promise<void>;
  listBySection(tenantId: string, sectionId: string): Promise<WorkshopAssignment[]>;
  listByWorkshop(tenantId: string, workshopId: string): Promise<WorkshopAssignment[]>;
}

export interface SessionRepository {
  findById(tenantId: string, id: string): Promise<LearningSession | null>;
  save(session: LearningSession, expectedVersion?: number): Promise<void>;
  listByStudent(tenantId: string, studentId: string, assignmentId?: string): Promise<LearningSession[]>;
}

export interface EvidenceRepository {
  findById(tenantId: string, id: string): Promise<EvidenceRecord | null>;
  save(evidence: EvidenceRecord): Promise<void>;
  listBySession(tenantId: string, sessionId: string): Promise<EvidenceRecord[]>;
  listByStudentAndAssignment(tenantId: string, studentId: string, assignmentId: string): Promise<EvidenceRecord[]>;
}

export interface EvaluationRunRecord {
  id: string;
  tenantId: string;
  assignmentId: string;
  studentId: string;
  sessionId?: string | null;
  policyVersion: string;
  decision: string;
  reasons: string[];
  confidence: number;
  suggestedScore?: number | null;
  proposal?: any;
  auditTrail: Record<string, any>;
  createdAt: number;
}

export interface EvaluationRepository {
  saveEvaluation(evaluation: FinalEvaluation): Promise<void>;
  findEvaluationById(tenantId: string, id: string): Promise<FinalEvaluation | null>;
  findEvaluationBySession(tenantId: string, sessionId: string): Promise<FinalEvaluation | null>;
  listEvaluationsByAssignment(tenantId: string, assignmentId: string): Promise<FinalEvaluation[]>;

  // evaluation_runs
  saveEvaluationRun(run: EvaluationRunRecord): Promise<void>;
  findEvaluationRunById(tenantId: string, id: string): Promise<EvaluationRunRecord | null>;
  listEvaluationRunsBySession(tenantId: string, sessionId: string): Promise<EvaluationRunRecord[]>;
}

export interface GradeRepository {
  saveGrade(grade: GradeDto): Promise<void>;
  findGrade(tenantId: string, studentId: string, assignmentId: string): Promise<GradeDto | null>;
  listGradesBySection(tenantId: string, sectionId: string, assignmentId?: string): Promise<GradeDto[]>;
}

export interface KnowledgeChunkRecord {
  id: string;
  tenantId: string;
  sourceId: string;
  chunkIndex: number;
  title: string;
  content: string;
  tokenCount: number;
  createdAt: number;
  pageStart?: number;
  pageEnd?: number;
}

export interface KnowledgeSearchItem {
  id: string;
  sourceId: string;
  title: string;
  content: string;
  verified: boolean;
  rank?: number;
  pageStart?: number;
  pageEnd?: number;
}

export interface KnowledgeRepository {
  saveSource(source: KnowledgeSourceDto): Promise<void>;
  findSourceById(tenantId: string, id: string): Promise<KnowledgeSourceDto | null>;
  listSourcesBySubject(tenantId: string, subjectId: string): Promise<KnowledgeSourceDto[]>;

  saveChunk(chunk: KnowledgeChunkRecord): Promise<void>;
  findChunkById(tenantId: string, id: string): Promise<KnowledgeChunkRecord | null>;
  listChunksBySource(tenantId: string, sourceId: string): Promise<KnowledgeChunkRecord[]>;

  searchChunks(
    tenantId: string,
    query: string,
    options?: { verifiedOnly?: boolean; limit?: number; subjectId?:string; sourceIds?:string[] }
  ): Promise<KnowledgeSearchItem[]>;
}

export interface ProfileRepository {
  saveProfile(profile: LearningProfile): Promise<void>;
  findByStudentAndSection(tenantId: string, studentId: string, sectionId: string): Promise<LearningProfile | null>;
  listBySection(tenantId: string, sectionId: string): Promise<LearningProfile[]>;
}

export interface AiCallRecord {
  id: string;
  tenantId: string;
  userId?: string | null;
  sessionId?: string | null;
  agentType: string;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  latencyMs: number;
  estimatedCostUsd: number | null;
  attemptCount?: number;
  simulated?: boolean;
  requestId?: string | null;
  correlationId?: string | null;
  taskType?: string | null;
  workflowId?: string | null;
  workflowType?: string | null;
  stage?: string | null;
  interactionId?: string | null;
  licensePeriodId?: string | null;
  usageSource?: 'PROVIDER_REPORTED' | 'FIXTURE' | 'ESTIMATED' | 'UNKNOWN' | null;
  callStatus?: 'COMPLETED' | 'REJECTED_RESPONSE' | 'FAILED_UNKNOWN' | null;
  priceCatalogId?: string | null;
  priceEffectiveFrom?: number | null;
  inputCostPerM?: number | null;
  outputCostPerM?: number | null;
  cachedInputCostPerM?: number | null;
  createdAt: number;
}

export interface AiCallRepository {
  recordCall(call: AiCallRecord): Promise<void>;
  insert(call: AiCallRecord): Promise<void>;
  listRecentCalls(tenantId: string, limit?: number): Promise<AiCallRecord[]>;
  getTenantUsage(
    tenantId: string,
    fromTimestamp: number,
    toTimestamp: number
  ): Promise<{
    totalCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCostUsd: number;
  }>;
}
