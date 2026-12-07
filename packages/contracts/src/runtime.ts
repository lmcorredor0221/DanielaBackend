/**
 * Contratos de Runtime de Aprendizaje y Sesiones (Slice 5 · §7.2 y §14)
 */

export type SessionStatus = 'NOT_STARTED' | 'ACTIVE' | 'PAUSED' | 'SUBMITTED' | 'COMPLETED' | 'ABANDONED';

export interface ChatMessageDto {
  role: 'ai' | 'me' | 'sys' | 'hint';
  text: string;
  timestamp: number;
}

export interface LearningSessionDto {
  tutorProfile?: import('./workshop-lifecycle.js').TutorProfile;
  scoringPolicy?: 'RUBRIC_LEGACY'|'QUESTION_HELP_V1';
  itemResults?: PublicWorkshopItemResultDto[];
  currentItemResult?: PublicWorkshopItemResultDto|null;
  permittedIntents?: readonly import('./workshop-lifecycle.js').WorkshopTurnIntent[];
  id: string;
  tenantId: string;
  studentId: string;
  assignmentId: string;
  workshopVersionNumber: number; // Inmutable fijada al iniciar
  currentPhaseIndex: number;
  currentItemIndex: number;
  attemptsCount: number;
  hintsCount: number;
  totalAttempts: number;
  totalHints: number;
  status: SessionStatus;
  startedAt: number;
  lastActivityAt: number;
  log: ChatMessageDto[];
}

/** Public projection: decimal strings preserve exact points; private references stay server-side. */
export interface PublicWorkshopItemResultDto {
  responseFormat?:string;
  maxHelpDeliveries?:number;
  maxAttemptsPerItem?:number;
  attemptsCount?:number;
  closureReason?:string;
  diagnosis?:import('./item-assessment.js').AnswerDiagnosis|null;
    componentScoring?:{provisional:boolean;score:string|null;components:Array<{componentId:string;label:string;weightBps:number;achievementBps:number;earnedPoints:string;maxPoints:string;helpFactorBps:number;status:'FULL'|'PARTIAL'|'NOT_DEMONSTRATED';levels?:Array<{levelId:string;label:string;achievementBps:number}>}>};
  itemId:string;
  status:import('./workshop-lifecycle.js').ItemProgressStatus;
  cycleIndex:0|1|2|3;
  highestDeliveredLevel:0|1|2|3;
  revision:number;
  maxPoints:number;
  points:string|null;
}
