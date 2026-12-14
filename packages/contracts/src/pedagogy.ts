import type { WorkshopLifecycleConfig, CurriculumMapping, ContentProvenance } from './workshop-lifecycle.js';
import type { ItemAssessmentSpec, ItemSupportPlan, PhaseSupportPlan, ResponsePolicy, KnowledgeSourceRole, AssessmentDefaults } from './item-assessment.js';
import type { MathVerificationPolicy } from './math-normalization.js';
import type { ResponseDemand, ActivityPreparation } from './response-demand.js';
import type { ActivityScoringPlan } from './activity-plan.js';
import type { AcademicScopeResolution } from './academic.js';
import type { WorkshopLanguage } from './language.js';

/**
 * Contratos del Modelo Pedagógico (Slice 3 · §6)
 */

export interface CompetencyDto {
  id: string;
  tenantId: string;
  subjectId: string;
  name: string;
  description?: string;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
  retiredAt?: number | null;
}

export interface ConceptDto {
  id: string;
  tenantId: string;
  subjectId: string;
  competencyIds: string[];
  name: string;
  description: string;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
  retiredAt?: number | null;
}

export interface LearningObjectiveDto {
  id: string;
  tenantId: string;
  subjectId: string;
  competencyIds: string[];
  conceptIds: string[];
  text: string;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
  retiredAt?: number | null;
}

export interface CurriculumCriterionDto {
  id: string;
  tenantId: string;
  subjectId: string;
  competencyIds: string[];
  objectiveIds: string[];
  conceptIds: string[];
  contextConceptIds: string[];
  text: string;
  offeringId?: string | null;
  scopeResolution?: AcademicScopeResolution;
  retiredAt?: number | null;
}

/**
 * MEJ-02 · Gobernanza cognitiva del TutorAgent frente al corpus documental del curso.
 * - STRICT_DOCS: grounding estricto, cero conocimiento externo.
 * - HYBRID: las fuentes son el marco conceptual; la IA solo aporta analogías y preguntas socráticas.
 * - AI_ONLY: conocimiento general de la disciplina (open domain).
 */
export type KnowledgeMode = 'STRICT_DOCS' | 'HYBRID' | 'AI_ONLY';

export const KNOWLEDGE_MODES: readonly KnowledgeMode[] = ['STRICT_DOCS', 'HYBRID', 'AI_ONLY'] as const;

/** Referencia privada y versionada del docente para verificación matemática. */
export interface MathNumericAcceptance {
  /** Maximum absolute difference accepted for a final numeric response. */
  absoluteTolerance?: number;
  /** Maximum relative difference accepted against the expected value. */
  relativeTolerance?: number;
  /** Accept after rounding both values to this many decimal places. */
  decimalPlaces?: number;
  /** Accept after rounding both values to this many significant digits. */
  significantDigits?: number;
  /** Explicit tie/precision policy; required with decimalPlaces or significantDigits. */
  roundingMode?: 'HALF_UP' | 'HALF_EVEN' | 'TOWARD_ZERO';
}

export interface MathVerificationSpec {
  kind: 'NUMERIC' | 'EXPRESSION' | 'DERIVATIVE' | 'INTEGRAL' | 'EQUATION' | 'QUANTITY';
  expectedExpression: string;
  sourceExpression?: string;
  requireIntegrationConstant?: boolean;
  /** Optional, teacher-authored acceptance for approximate numeric answers. Missing means exact. */
  numericAcceptance?: MathNumericAcceptance;
  /** Single ASCII variable for EQUATION references; omitted means x. */
  variable?: string;
  /** Teacher-authored domain restrictions for EQUATION references. */
  excludedValues?: string[];
  /** Required target unit for QUANTITY references; symbols are case-sensitive. */
  unit?: string;
}

/** Fragmento indexado de una fuente de conocimiento (unidad mínima de recuperación RAG). */
export interface DocumentChunkDto {
  id: string;
  sourceId?: string;
  sourceTitle: string;
  content: string;
  pageStart?: number;
  pageEnd?: number;
}

export interface KnowledgeSourceDto {
  id: string;
  tenantId: string;
  subjectId: string;
  /** Legacy provenance only. Course catalog sources need no consumer owner. */
  tutorProfileId?: string;
  /** Legacy provenance only; new source records belong to the course. */
  ownerDraftId?: string;
  title: string;
  type: 'PDF' | 'GUIDE' | 'REPOSITORY' | 'EXTERNAL_URL';
  reference: string;
  verified: boolean;
  sourceStatus?: 'ACTIVE' | 'ARCHIVED';
  contentHash?: string;
  pipelineVersion?: string;
  fileId?: string;
  supersedesSourceId?: string;
  createdBy?: string;
  verifiedBy?: string;
  verifiedAt?: number;
  createdAt?: number;
  /** MEJ-02: texto extraído de la fuente (opcional) */
  content?: string;
  /** MEJ-02: fragmentos indexados para recuperación */
  chunks?: DocumentChunkDto[];
}

export interface RubricCriterionConfigDto {
  id: string;
  name: string;
  weight: number; // Porcentaje (la suma de criterios debe dar 100)
  description: string;
}

export interface PedagogicalWelcomeArtifactDto {
  schemaVersion: 1 | 2;
  sourceHash: string;
  text: string;
  opening: string;
  publicRules?: {
    objective: string | null;
    totalPoints: number | null;
    scaleMax: number | null;
    evaluationMode: string;
    attemptText: string | null;
    helpLimit: number;
    factors: number[];
    helpFactorText: string;
    helpFactorsPublic: boolean;
  };
  generatedAt: number;
  provider: string;
  model: string;
  promptVersion: string;
  inputTokens: number;
  outputTokens: number;
  editedByTeacher?: boolean;
}

export interface WorkshopConfigDto extends WorkshopLifecycleConfig {
  /** Generated once during authoring; reused by student sessions without an LLM call. */
  pedagogicalWelcome?: PedagogicalWelcomeArtifactDto;
  /** Indicates that activity-level curriculum/evidence tracing is present in this version. */
  pedagogicalDesignVersion?: number;
  pedagogicalReview?: { contentHash?: string; version: number; status: 'PASS' | 'NEEDS_REVIEW' | 'BLOCKED'; issues: Array<{ severity: 'BLOCKER' | 'WARN'; code: string; path: string; message: string; action?: string }> };
  responsePolicy?: ResponsePolicy;
  assessmentDefaults?: AssessmentDefaults;
  knowledgeSourceRoles?: Record<string, KnowledgeSourceRole>;
  objective: string;
  competencyIds: string[];
  concepts: string;
  prerequisites: string;
  outOfScope: string;
  interactionPolicy: string;
  explainWhen: string;
  hintsPolicy: string;
  maxHints: number;
  feedbackPolicy: string;
  adaptationPolicy: string;
  evidencesToCollect: string;
  recheckExercise: string;
  achievementCriterion: string;
  evalMode: 'Automática' | 'Manual' | 'Híbrida';
  minConfidence: number;
  rubricCriteria: RubricCriterionConfigDto[];
  knowledgeSourceIds: string[];
  /** MEJ-02: política de adhesión documental del TutorAgent (por defecto HYBRID si hay fuentes, AI_ONLY si no) */
  knowledgeMode?: KnowledgeMode;
  /** MEJ-02: fragmentos documentales autorizados para el taller */
  documentChunks?: DocumentChunkDto[];
  /** Estrategia de formulación de pistas: TEACHER (docente), DANIELA_AI (dinámica IA), HYBRID (híbrida contextualizada) */
  hintGenerationMode?: 'TEACHER' | 'DANIELA_AI' | 'HYBRID';
  /** Tolerancia de esfuerzo y persistencia (0% a 100%, por defecto 50%). Otorga crédito proporcional a fases no resueltas tras agotar 3 pistas */
  effortTolerancePercent?: number;
  language: 'es' | 'en' | 'fr' | 'pt';
  phases: {
    name: string;
    learningGoal?: string;
    difficultyBand?: 'FOUNDATION' | 'GUIDED' | 'TRANSFER';
    supportPlan?: PhaseSupportPlan;
    items: {
      id?: string;
      /** Traceable plan generated before the student-facing question. */
      activityPlan?: {
        responseDemand?: ResponseDemand;
        preparation?: ActivityPreparation;
        /** Optional: only independently gradable parts receive component scoring. */
        scoringComponents?: ActivityScoringPlan['components'];
        activityId: string;
        role: 'FOUNDATION' | 'PRACTICE' | 'INTEGRATION' | 'TRANSFER';
        purpose: string;
        cognitiveOperation: string;
        evidenceUnits: Array<{ id: string; description: string }>;
        curriculum?: {
          competencyIds: string[];
          learningObjectiveIds: string[];
          conceptIds: string[];
          curriculumCriterionIds: string[];
        };
        criterionIds: string[];
        prerequisiteActivityIds: string[];
        difficultyBand: 'FOUNDATION' | 'GUIDED' | 'TRANSFER';
      };
      question: string;
      scenario?: string;
      learningPurpose?: string;
      cognitiveOperation?: string;
      expectedEvidence?: string;
      assessmentSpec?: ItemAssessmentSpec;
      supportPlan?: ItemSupportPlan;
      supportPlanMode?: 'INHERIT' | 'CUSTOM' | 'NONE';
      maxPoints?: number;
      curriculum?: CurriculumMapping;
      examples?: string[];
      provenance?: ContentProvenance;
      requiresIndependentAchievement?: boolean;
      expectedAnswerRegexes: string[];
      /** Nunca incluir estos campos en el DTO del estudiante. */
      expectedSolution?: string;
      mathVerification?: MathVerificationSpec;
      /** Explicit per-item math policy. Absence preserves legacy inference. */
      mathVerificationPolicy?: MathVerificationPolicy;
      /** Also verify conceptual/rubric criteria after math succeeds; never override a math veto. */
      semanticVerificationRequired?: boolean;
      competencyId?: string | null;
      hints: string[];
      explanation: string;
    }[];
  }[];
}

export interface WorkshopVersionDto {
  versionNumber: number;
  workshopId: string;
  createdAt: number;
  createdById: string;
  changeNote: string;
  config: WorkshopConfigDto;
  tutorPromptSpec: string;
  evaluatorPromptSpec: string;
}

export interface WorkshopDto {
  id: string;
  tenantId: string;
  subjectId: string;
  title: string;
  status: 'DRAFT' | 'IN_REVIEW' | 'PUBLISHED' | 'ARCHIVED';
  publishedVersionNumber: number | null;
  config: WorkshopConfigDto;
  versions: WorkshopVersionDto[];
}

export interface WorkshopAssignmentDto {
  id: string;
  tenantId: string;
  workshopId: string;
  sectionId: string;
  publishedVersionNumber: number; // Siempre fijado a una versión inmutable
  weight: number; // 0..100 %
  isGraded: boolean;
  evalMode: 'Automática' | 'Manual' | 'Híbrida';
  minConfidence: number;
  dueDate: number;
  status: 'DRAFT' | 'PUBLISHED' | 'ARCHIVED';
  /** MEJ-03: configuración del nodo dentro de la ruta adaptativa */
  pathwayConfig?: PathwayConfigDto;
  recipientStudentId?: string | null;
  remediationPlanId?: string | null;
}

/* ------------------------------------------------------------------ */
/* T053 · Vista de estudiante sin soluciones (Anti-Spoiler)           */
/* ------------------------------------------------------------------ */

export interface StudentWorkshopItemDto {
  id?: string;
  itemIndex: number;
  question: string;
  /** Contexto narrativo publicado para el estudiante; no incluye clave ni solución. */
  scenario?: string;
  competencyId?: string | null;
  /** Recurso visual seguro para esta pregunta, heredado solo si la fase la seleccionó. */
  supportPlan?: import('./item-assessment.js').PublicSupportPlan;
  materialUnavailable?: boolean;
  graphAvailable?: boolean;
  hasGraph?: boolean;
  graphRequired?: boolean;
  /** Solo las pistas que han sido desbloqueadas para el estudiante */
  unlockedHints: string[];
  totalHintsAvailable: number;
}

export interface StudentWorkshopPhaseDto {
  phaseIndex: number;
  name: string;
  items: StudentWorkshopItemDto[];
}

export interface StudentWorkshopViewDto {
  language?: string;
  assignmentId: string;
  workshopId: string;
  versionNumber: number;
  title: string;
  objective: string;
  subjectId: string;
  dueDate: number;
  isGraded: boolean;
  evalMode: string;
  currentPhaseIndex?: number;
  currentItemIndex?: number;
  phases: StudentWorkshopPhaseDto[];
}

/* ------------------------------------------------------------------ */
/* MEJ-03 · Rutas de aprendizaje adaptativas                           */
/* ------------------------------------------------------------------ */

/** Nivel de dominio por competencia: 0 Insuficiente · 1 En desarrollo · 2 Con apoyo · 3 Independiente */
export type MasteryLevel = 0 | 1 | 2 | 3;

export type PathwayNodeType = 'CORE' | 'REMEDIAL' | 'ADVANCED';

export type PathwayNodeStatus = 'COMPLETED' | 'AVAILABLE' | 'LOCKED' | 'RECOMMENDED';

export interface PathwayPrerequisiteDto {
  competencyId: string;
  minLevel: MasteryLevel;
}

export interface PathwayConfigDto {
  /** CORE: secuencia regular · REMEDIAL: nivelación y andamiaje · ADVANCED: reto de profundización */
  nodeType: PathwayNodeType;
  /** Competencia que gobierna la ramificación (por defecto, la primera del taller) */
  competencyId?: string;
  /** Prerrequisitos de entrada: el nodo queda LOCKED si no se cumplen */
  prerequisites?: PathwayPrerequisiteDto[];
  /** REMEDIAL: se recomienda si el nivel en la competencia es <= este umbral (por defecto 1) */
  activateWhenLevelAtMost?: MasteryLevel;
  /** ADVANCED: se desbloquea si el nivel en la competencia es >= este umbral (por defecto 3) */
  activateWhenLevelAtLeast?: MasteryLevel;
}

export interface PathwayNodeDto {
  assignmentId: string;
  workshopId: string;
  title: string;
  type: PathwayNodeType;
  competencyId: string;
  status: PathwayNodeStatus;
  masteryLevelDemonstrated: MasteryLevel | null;
  prerequisitesMet: boolean;
  unlockReason: string;
}

/* ------------------------------------------------------------------ */
/* MEJ-01 · Ingesta curricular de documentos (AuthoringAgent)          */
/* ------------------------------------------------------------------ */

export interface ParseDocumentRequestDto {
  documentBase64: string;
  fileName: string;
  subjectId?: string;
  subjectName?: string;
  competencies?: Array<{ id: string; name: string }>;
  knowledgeMode?: KnowledgeMode;
}

/** Fase extraída de un documento curricular (formato compatible con el creador SPA) */
export interface ParsedPhaseDto {
  name: string;
  learningGoal?: string;
  difficultyBand?: 'FOUNDATION' | 'GUIDED' | 'TRANSFER';
  supportPlan?: string;
  items: Array<{
    q: string;
    scenario?: string;
    learningPurpose?: string;
    cognitiveOperation?: string;
    expectedEvidence?: string;
    expect: string[];
    hints: string[];
    explain: string;
    sampleAnswer?: string;
    expectedSolution?: string;
    maxPoints?: number;
    responseType?: string;
    supportPlan?: unknown;
    supportPlanMode?: 'CUSTOM' | 'NONE' | 'INHERIT';
    assessmentSpec?: unknown;
    mathVerification?: unknown;
    mathVerificationPolicy?: unknown;
    responsePolicyOverride?: unknown;
    comp?: string | null;
    activityPlan?: {
      responseDemand?: ResponseDemand;
      preparation?: ActivityPreparation;
      scoringComponents?: ActivityScoringPlan['components'];
      activityId: string;
      role: 'FOUNDATION' | 'PRACTICE' | 'INTEGRATION' | 'TRANSFER';
      purpose: string;
      cognitiveOperation: string;
      evidenceUnits: Array<{ id: string; description: string }>;
      curriculum?: { competencyIds: string[]; learningObjectiveIds: string[]; conceptIds: string[]; curriculumCriterionIds: string[] };
      criterionIds: string[];
      prerequisiteActivityIds: string[];
      difficultyBand: 'FOUNDATION' | 'GUIDED' | 'TRANSFER';
    };
  }>;
}

/** DraftPatch generado a partir de un documento: listo para inyectarse en el paso «Propuesta» */
export interface ParsedCurriculumDraftDto {
  language: WorkshopLanguage;
  title: string;
  objective: string;
  competencyNames: string[];
  concepts: string;
  prereq: string;
  outOfScope: string;
  interaction: string;
  explainWhen: string;
  hintsPolicy: string;
  maxHints: number;
  feedback: string;
  adapt: string;
  evidences: string;
  recheck: string;
  achievement: string;
  evalMode: 'Automática' | 'Manual' | 'Híbrida';
  rubricCriteria: Array<{ id: string; name: string; weight: number; desc: string }>;
  sources: string;
  knowledgeMode: KnowledgeMode;
  documentChunks: DocumentChunkDto[];
  phaseNames: string[];
  phases: ParsedPhaseDto[];
  exampleQ: string;
  exampleA: string;
  pedagogicalDesignVersion?: number;
  pedagogicalReview?: { contentHash?: string; version: number; status: 'PASS' | 'NEEDS_REVIEW' | 'BLOCKED'; issues: Array<{ severity: 'BLOCKER' | 'WARN'; code: string; path: string; message: string; action?: string }> };
}

export interface ParsedCurriculumDto {
  success: boolean;
  fileName: string;
  extractedCharacters: number;
  extractionMethod: 'LLM' | 'HEURISTIC';
  textExtractor: string;
  warnings: string[];
  config: ParsedCurriculumDraftDto;
}
