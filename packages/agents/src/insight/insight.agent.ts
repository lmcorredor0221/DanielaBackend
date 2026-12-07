import type {
  LearningInsightDto,
  RiskLevel,
  InterventionRecommendationDto,
  LearningProfileDto
} from '@plataforma/contracts';

export interface InsightAnalysisInput {
  tenantId: string;
  sectionId: string;
  studentId: string;
  profile: LearningProfileDto;
  recentSessionsCount: number;
  averageHintsPerSession: number;
  inactivityDays?: number;
}

export class LearningInsightAgent {
  /**
   * Analiza longitudinalmente la trayectoria pedagógica de un estudiante
   * emitiendo alertas tempranas y recomendaciones accionables para el docente (§7.4).
   */
  static analyzeStudent(input: InsightAnalysisInput): LearningInsightDto {
    const { tenantId, sectionId, studentId, profile, averageHintsPerSession, inactivityDays = 0 } = input;

    const struggles: string[] = [];
    const recommendations: InterventionRecommendationDto[] = [];
    let riskScore = 0;

    // 1. Evaluación de dependencia de ayudas (Andamiaje excesivo)
    const assistedTotal = profile.competencies.reduce((acc, c) => acc + c.assistedEvidenceCount, 0);
    const independentTotal = profile.competencies.reduce((acc, c) => acc + c.independentEvidenceCount, 0);

    if (assistedTotal > 2 && independentTotal === 0) {
      struggles.push('Alta dependencia de pistas: no ha consolidado resoluciones independientes.');
      riskScore += 35;
      recommendations.push({
        target: 'STUDENT',
        studentId,
        suggestedAction: 'Asignar taller de afianzamiento conceptual con complejidad reducida y comprobación autónoma.',
        urgency: 'PREVENTIVA',
        pedagogicalRationale: 'El estudiante alcanza el objetivo sólo cuando se le entregan pistas; requiere andamiaje intermedio.'
      });
    }

    // 2. Evaluación de inactividad
    if (inactivityDays >= 7) {
      struggles.push(`Inactividad prolongada detectada (${inactivityDays} días sin interacciones).`);
      riskScore += 40;
      recommendations.push({
        target: 'STUDENT',
        studentId,
        suggestedAction: 'Enviar recordatorio pedagógico motivacional y habilitar sesión de tutoría guiada.',
        urgency: 'INMEDIATA',
        pedagogicalRationale: 'Riesgo alto de desenganche del ritmo de la sección académica.'
      });
    }

    // 3. Evaluación de avance general de competencias
    if (profile.overallMasteryPercentage < 40 && profile.competencies.length > 0) {
      struggles.push(`Dominio global actual en ${profile.overallMasteryPercentage}% (por debajo del umbral esperado).`);
      riskScore += 25;
      recommendations.push({
        target: 'GROUP',
        suggestedAction: 'Revisar en clase plenaria los conceptos prerrequisito identificados con mayor fricción.',
        urgency: 'SEGUIMIENTO',
        pedagogicalRationale: 'Varios criterios fundacionales no han alcanzado nivel 2 de suficiencia.'
      });
    }

    const riskLevel: RiskLevel = riskScore >= 60 ? 'HIGH' : riskScore >= 30 ? 'MEDIUM' : 'LOW';

    return {
      agent: 'LearningInsightAgent',
      tenantId,
      sectionId,
      studentId,
      riskLevel,
      dropoutRiskPercentage: Math.min(95, riskScore),
      observedStruggles: struggles,
      recommendations,
      generatedAt: Date.now()
    };
  }
}
