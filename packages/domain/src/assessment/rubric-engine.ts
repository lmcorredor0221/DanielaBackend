import { ValidationError } from '../errors.js';
import type {
  RubricCriterionConfigDto,
  CriterionEvaluationResult,
  CriterionAlignmentStatus
} from '@plataforma/contracts';

export interface RubricCalculationInput {
  criteriaConfigs: RubricCriterionConfigDto[];
  rawCriterionResults: {
    criterionId: string;
    level: number; // 0..3
    independenceMode: 'INDEPENDENT' | 'ASSISTED';
    rationale: string;
    evidenceQuotes: string[];
    alignmentStatus?: CriterionAlignmentStatus;
  }[];
  rigorLevel?: 'FORMATIVE' | 'STANDARD' | 'RIGOROUS';
  gradingScale?: '0.0 - 5.0';
  /** Tolerancia al esfuerzo configurada por taller (0 a 100 %, por defecto 50 %) */
  effortTolerancePercent?: number;
  /** Si la fase concluyó por agotamiento de pistas sin resolución completa */
  isUnresolvedGap?: boolean;
  hintsUsedCount?: number;
  attemptsCount?: number;
}

export interface RubricCalculationResult {
  criterionResults: CriterionEvaluationResult[];
  suggestedScore: number; // 0.0 a 5.0
  scale: string;
}

/**
 * Motor Determinista de Calificación de Rúbricas (RubricEngine · §8)
 * Garantiza exactitud matemática (evita errores aritméticos de LLMs)
 */
export class RubricEngine {
  static compute(input: RubricCalculationInput): RubricCalculationResult {
    const { criteriaConfigs, rawCriterionResults } = input;

    // Every configured criterion must occur exactly once. Never silently merge
    // duplicate evidence or assign an unknown ID the first criterion's weight.
    const criteriaById = new Map(criteriaConfigs.map(criterion => [criterion.id, criterion]));
    if (!criteriaConfigs.length || criteriaById.size !== criteriaConfigs.length
      || criteriaConfigs.some(criterion => !criterion.id.trim() || !Number.isFinite(criterion.weight) || criterion.weight < 0)) {
      throw new ValidationError('La rúbrica requiere IDs únicos no vacíos y pesos finitos no negativos.');
    }

    // Validación de que los pesos de la rúbrica sumen 100 %
    const totalWeight = criteriaConfigs.reduce((sum, c) => sum + c.weight, 0);
    if (totalWeight !== 100) {
      throw new ValidationError(`Los pesos de la rúbrica deben sumar 100 % (actual: ${totalWeight} %).`);
    }

    const resultIds = new Set<string>();
    for (const raw of rawCriterionResults) {
      if (!criteriaById.has(raw.criterionId) || resultIds.has(raw.criterionId)) {
        throw new ValidationError(`Criterio desconocido o duplicado: ${raw.criterionId}.`);
      }
      resultIds.add(raw.criterionId);
    }
    if (resultIds.size !== criteriaById.size) {
      throw new ValidationError('Faltan resultados de criterios obligatorios de la rúbrica.');
    }

    let weightedSum = 0;
    const computedCriteria: CriterionEvaluationResult[] = [];

    for (const raw of rawCriterionResults) {
      const cfg = criteriaById.get(raw.criterionId)!;
      const weight = cfg.weight;

      let criterionScore: number;
      let calculatedLevel = raw.level;

      // Si viene con estado de alineación normalizado por la Capa Semántica Verificada:
      if (raw.alignmentStatus) {
        const isFailed = raw.alignmentStatus === 'MISCONCEPTION' || raw.independenceMode === ('FAILED' as any);
        const isAssisted = raw.independenceMode === 'ASSISTED';
        const rigor = input.rigorLevel || 'STANDARD';

        if (isFailed) {
          calculatedLevel = 1;
          const tol = input.effortTolerancePercent != null ? input.effortTolerancePercent : 50;
          // Si el estudiante demostró persistencia usando pistas e intentos, otorgar crédito de esfuerzo
          const effortRatio = Math.min(1.0, ((input.attemptsCount ?? 2) / 3) * 0.5 + ((input.hintsUsedCount ?? 2) / 3) * 0.5);
          const effortBonus = +(1.6 * effortRatio * (tol / 100)).toFixed(1);
          criterionScore = Math.min(3.5, +(1.6 + effortBonus).toFixed(1));
        } else if (raw.alignmentStatus === 'MET') {
          calculatedLevel = isAssisted ? 2 : 3;
          criterionScore = isAssisted
            ? (rigor === 'FORMATIVE' ? 4.2 : 3.9)
            : (rigor === 'FORMATIVE' ? 5.0 : 4.8);
        } else if (raw.alignmentStatus === 'PARTIAL') {
          calculatedLevel = 2;
          criterionScore = isAssisted
            ? (rigor === 'FORMATIVE' ? 3.6 : 3.2)
            : (rigor === 'FORMATIVE' ? 4.0 : 3.7);
        } else {
          // MISSING
          calculatedLevel = 1;
          criterionScore = 2.0;
        }
      } else if ((raw as any).score != null) {
        criterionScore = Math.max(1.0, Math.min(5.0, Number(Number((raw as any).score).toFixed(1))));
      } else {
        const isFailed = raw.independenceMode === ('FAILED' as any) || raw.level === 0;
        const isAssisted = raw.independenceMode === 'ASSISTED';
        const baseScore = isFailed ? 1.5 : raw.level >= 3 ? 4.7 : raw.level === 2 ? 3.8 : 2.5;
        const penalty = isAssisted ? 0.3 : 0;
        criterionScore = Math.max(1.0, Math.min(5.0, Number((baseScore - penalty).toFixed(1))));
      }

      weightedSum += criterionScore * (weight / 100);

      computedCriteria.push({
        criterionId: raw.criterionId,
        criterionName: cfg?.name ?? 'Criterio',
        weight,
        level: calculatedLevel,
        independenceMode: raw.independenceMode,
        rationale: raw.rationale,
        evidenceQuotes: raw.evidenceQuotes,
        score: criterionScore
      });
    }

    const finalScore = Number(Math.max(1.0, Math.min(5.0, weightedSum)).toFixed(1));

    return {
      criterionResults: computedCriteria,
      suggestedScore: finalScore,
      scale: '0.0 - 5.0'
    };
  }

  /**
   * Consolida la calificación proporcional del taller al finalizar, ponderando las fases resueltas
   * y reconociendo el crédito de esfuerzo (effortTolerancePercent) sobre fases que registraron brechas.
   */
  static computeWorkshopProportionalScore(
    phaseScores: number[],
    gapsCount: number,
    effortTolerancePercent: number = 50
  ): {
    finalScore: number;
    effortBonusApplied: number;
    diagnosticStatus: 'FULL_MASTERY' | 'COMPLETED_WITH_HINTS' | 'NEEDS_REINFORCEMENT';
  } {
    if (!phaseScores.length) {
      return { finalScore: 3.0, effortBonusApplied: 0, diagnosticStatus: 'FULL_MASTERY' };
    }

    const rawAvg = phaseScores.reduce((a, b) => a + b, 0) / phaseScores.length;

    // Si hubo brechas no resueltas tras las 3 pistas
    let effortBonus = 0;
    if (gapsCount > 0 && effortTolerancePercent > 0) {
      // Reconoce crédito proporcional al esfuerzo respecto al promedio de las otras fases
      const resolvedScores = phaseScores.filter(s => s >= 3.5);
      const masteryAvg = resolvedScores.length ? (resolvedScores.reduce((a, b) => a + b, 0) / resolvedScores.length) : 3.5;
      effortBonus = +((masteryAvg - rawAvg) * (effortTolerancePercent / 100) * 0.5).toFixed(1);
    }

    const finalScore = Number(Math.max(1.0, Math.min(5.0, rawAvg + Math.max(0, effortBonus))).toFixed(1));
    const diagnosticStatus = gapsCount === 0
      ? 'FULL_MASTERY'
      : gapsCount === 1
        ? 'COMPLETED_WITH_HINTS'
        : 'NEEDS_REINFORCEMENT';

    return {
      finalScore,
      effortBonusApplied: Math.max(0, effortBonus),
      diagnosticStatus
    };
  }
}
