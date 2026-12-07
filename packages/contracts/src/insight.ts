export type RiskLevel = 'LOW' | 'MEDIUM' | 'HIGH';

export interface InterventionRecommendationDto {
  target: 'STUDENT' | 'GROUP';
  studentId?: string;
  competencyId?: string;
  suggestedAction: string;
  urgency: 'INMEDIATA' | 'PREVENTIVA' | 'SEGUIMIENTO';
  pedagogicalRationale: string;
}

export interface LearningInsightDto {
  agent: 'LearningInsightAgent';
  tenantId: string;
  sectionId: string;
  studentId?: string;
  riskLevel: RiskLevel;
  dropoutRiskPercentage: number;
  observedStruggles: string[];
  recommendations: InterventionRecommendationDto[];
  generatedAt: number;
}
