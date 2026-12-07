/**
 * Tipos y Contratos para el Arnés de Pruebas E2E Multi-Agente y Usabilidad Cognitiva (Testing & Usability Harness)
 */

export type StudentArchetype =
  | 'AUTONOMOUS'          // Estudiante brillante/autónomo: resuelve al 1er intento con razonamiento analítico
  | 'SCAFFOLDED'           // Estudiante con dudas: comete errores conceptuales, usa 1-2 pistas y refina
  | 'STRUGGLING_GAP'       // Estudiante con dificultades: agota las 3 pistas, no bloquea y registra brecha
  | 'EVASIVE_EXPLORER'     // Estudiante evasivo/ambiguo: prueba guardrails, preguntas fuera de alcance y pide aclaraciones
  | 'ADVANCED_MATH';       // Estudiante de cálculo: expresiones trascendentes, LaTeX, atajos y cálculo integral (+ C)

export type TeacherArchetype =
  | 'INNOVATIVE_EXPLORER'  // Docente nuevo explorando sin inducción (autoría asistida, PDFs, rúbricas)
  | 'STRICT_EVALUATOR'     // Docente de certificación rigurosa (rigor STANDARD/STRICT, revisión y calibración)
  | 'SUPPORTIVE_MENTOR';   // Docente formativo (seguimiento a grupos, planes de mejoramiento y refuerzo)

export interface UsabilityMissionGoal {
  id: string;
  role: 'DOCENTE' | 'ESTUDIANTE';
  title: string;
  description: string;
  targetViewKeyword: string;
  expectedOptimalSteps: number;
}

export interface PerceivedUiAffordance {
  elementLabel: string;
  elementType: 'NAV_LINK' | 'BUTTON' | 'CARD' | 'TAB' | 'INPUT' | 'BADGE';
  targetRoute?: string;
  semanticRelevanceToGoal: number; // 0.0 a 1.0 (Information Scent)
  perceivedPurpose: string;
}

export interface NavigationStepDto {
  stepNumber: number;
  currentView: string;
  perceivedAffordancesCount: number;
  chosenAction: string;
  agentRationale: string;
  isOptimalStep: boolean;
  timeSpentSec: number;
  deadClickDetected?: boolean;
}

export interface UsabilityMissionResultDto {
  missionId: string;
  role: 'DOCENTE' | 'ESTUDIANTE';
  missionTitle: string;
  status: 'SUCCESS' | 'CONFUSED' | 'ABANDONED';
  totalStepsTaken: number;
  optimalStepsExpected: number;
  distinctViewsVisited: number;
  /** Fórmula Lostness: L = sqrt((N/S - 1)^2 + (R/N - 1)^2) */
  lostnessScore: number;
  isLost: boolean; // Lostness > 0.4 indica desorientación
  deadClicksCount: number;
  timeOnTaskSec: number;
  navigationPath: string[];
  frictionPoints: string[];
  suggestedUxImprovement?: string;
}

export interface PedagogicalAuditResultDto {
  sessionId: string;
  workshopTitle: string;
  studentArchetype: StudentArchetype;
  totalAttempts: number;
  hintsUsedCount: number;
  finalScoreSuggested: number;
  scale: string;
  isUnresolvedGapRecorded: boolean;
  blockedStudentSession: boolean; // Violación crítica si es true
  spoilerDetectedInHints: boolean; // Violación pedagógica si es true
  socraticRigorScore: number; // 0 a 100
  falsePositiveDetected: boolean;
  falseNegativeDetected: boolean;
  pedagogicalObservations: string[];
}

export interface GapFindingDto {
  gapId: string;
  category: 'UX_DISCOVERABILITY' | 'PEDAGOGICAL_RIGOR' | 'SYSTEM_RELIABILITY';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  title: string;
  affectedRole: 'DOCENTE' | 'ESTUDIANTE' | 'BOTH';
  contextDescription: string;
  evidenceQuoteOrPath: string;
  recommendedAction: string;
}

export interface E2EQualityAuditReportDto {
  timestamp: number;
  totalMissionsSimulated: number;
  usabilitySuccessRatePercent: number;
  averageLostnessMetric: number;
  pedagogicalSessionsAudited: number;
  pedagogicalRigorAverage: number;
  zeroBlockViolations: boolean;
  zeroSpoilerViolations: boolean;
  usabilityMissionResults: UsabilityMissionResultDto[];
  pedagogicalAuditResults: PedagogicalAuditResultDto[];
  gapFindings: GapFindingDto[];
  commercialHighlights: {
    marketingClaimsVerified: string[];
    pitchDeckEvidenceQuotes: string[];
    userGuideQuickSteps: Record<string, string[]>;
  };
}
