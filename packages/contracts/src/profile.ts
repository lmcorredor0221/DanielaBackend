export type MasteryStatus = 'CONFIRMED_TEACHER' | 'AI_PROPOSAL_PENDING' | 'INSUFFICIENT_EVIDENCE';

export interface CompetencyMasteryRecordDto {
  id: string;
  evaluationId: string;
  assignmentId: string;
  level: number; // 0..3
  independenceMode: 'INDEPENDENT' | 'ASSISTED';
  score: number; // 0.0..5.0
  status: MasteryStatus;
  confirmedById?: string | null;
  confirmedAt: number;
  evidenceQuotes?: string[];
}

export interface CompetencyProgressDto {
  competencyId: string;
  competencyCode: string;
  competencyName: string;
  currentLevel: number; // 0..3
  status: MasteryStatus;
  independentEvidenceCount: number;
  assistedEvidenceCount: number;
  lastAssessedAt: number | null;
  history: CompetencyMasteryRecordDto[];
}

export interface LearningProfileDto {
  id: string;
  tenantId: string;
  studentId: string;
  subjectId: string;
  sectionId: string;
  competencies: CompetencyProgressDto[];
  overallMasteryPercentage: number;
  updatedAt: number;
}
