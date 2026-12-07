import type {
  EvaluationProposal,
  WorkshopConfigDto,
  CriterionEvaluationResult
} from '@plataforma/contracts';
import { RubricEngine } from '@plataforma/domain';

export interface EvaluatorInput {
  competencyId: string;
  activityPhase: string;
  studentResponse: string;
  observedError?: string;
  helpReceived: string;
  attemptsCount: number;
  hintsUsed: number;
  isIndependent: boolean;
  config: WorkshopConfigDto;
}

const STOPWORDS_ES = new Set([
  'de', 'la', 'que', 'el', 'en', 'y', 'a', 'los', 'del', 'se', 'las', 'por', 'un', 'para',
  'con', 'no', 'una', 'su', 'al', 'lo', 'como', 'más', 'pero', 'sus', 'le', 'ya', 'o',
  'este', 'sí', 'porque', 'esta', 'entre', 'cuando', 'muy', 'sin', 'sobre', 'también',
  'me', 'hasta', 'hay', 'donde', 'quien', 'desde', 'todo', 'nos', 'durante', 'todos',
  'uno', 'les', 'ni', 'contra', 'otros', 'ese', 'eso', 'ante', 'ellos', 'e', 'esto', 'mí',
  'antes', 'algunos', 'qué', 'unos', 'yo', 'otro', 'otras', 'otra', 'él', 'tanto', 'esa',
  'estos', 'mucho', 'quienes', 'nada', 'muchos', 'cual', 'sea', 'poco', 'ella', 'mayor',
  'cada', 'caso', 'debe', 'cómo', 'cuál', 'puede'
]);

function extractSubstantiveKeywords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-záéíóúñ0-9\s]/gi, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4 && !STOPWORDS_ES.has(w));
}

/**
 * @deprecated Para uso exclusivo de demo / simulación offline.
 * En producción se debe usar el servicio de extracción estricto por LLM con EvaluationPolicy.
 */
export class EvaluatorAgent {
  /**
   * Evalúa la evidencia frente a la rúbrica y utiliza RubricEngine para el cálculo determinista.
   * Reglas de integridad:
   * - Respuestas vacías, repetitivas (<3 chars, >=5 chars iguales) o evasiones explícitas son FAILED (nivel 1).
   * - Nunca autoaprueba: reviewRequired = true siempre.
   * - Si no hay coincidencia semántica con la rúbrica, confianza = 0 y nivel 1.
   */
  static evaluate(input: EvaluatorInput): EvaluationProposal {
    const { isIndependent, attemptsCount, hintsUsed, config, studentResponse, observedError } = input;
    const rub = config.rubricCriteria || [];
    const textRaw = String(studentResponse || '').trim();
    const textLower = textRaw.toLowerCase();

    // Detección de evasión conservadora (sin palabras comunes como "prueba" o "incorrecto")
    const isRepeatedChars = /(.)\1{4,}/.test(textRaw);
    const isExactEvasion = /^(no s[eé]|no se|asdf|me rindo|nose)$/i.test(textLower);
    const isTooShort = textRaw.length < 3;
    const isEvasive = isTooShort || isRepeatedChars || isExactEvasion;
    const isFailed = isEvasive || (!isIndependent && attemptsCount >= 3);

    // Conteo de coincidencias sustantivas con la rúbrica o con el contexto de la actividad
    let totalKeywordMatches = 0;
    const allRubricWords = extractSubstantiveKeywords(
      rub.map(r => `${r.name} ${r.description || ''}`).join(' ') + ' ' + (config.objective || '') + ' ' + (config.concepts || '')
    );
    for (const w of allRubricWords) {
      if (textLower.includes(w)) totalKeywordMatches++;
    }

    // Si el texto no contiene conceptos ni números/operadores relevantes frente a la rúbrica
    const hasMathOrConcepts = totalKeywordMatches > 0 || /[0-9+\-*\/=]/.test(textRaw);
    const hasRubricRelevance = !isEvasive && hasMathOrConcepts;

    // Nivel cualitativo: 3 (Sobresaliente independiente), 2 (Logro asistido/con pistas), 1 (En desarrollo)
    const overallLevel = isFailed || !hasRubricRelevance
      ? 1
      : isIndependent && !observedError
        ? 3
        : hintsUsed <= 1 && attemptsCount <= 2
          ? 2
          : 1;

    const indepMode = isFailed ? 'FAILED' : isIndependent ? 'INDEPENDENT' : 'ASSISTED';

    // Confianza determinista: 0 si falló o es irrelevante; en otro caso máx 70 (nunca autoaprueba)
    const confidence = isFailed || !hasRubricRelevance
      ? 0
      : Math.min(70, Math.max(40, 70 - attemptsCount * 7 - hintsUsed * 5));

    // Mapeo cualitativo criterio por criterio
    const rawResults = rub.map((r, idx) => {
      const critLevel = isFailed || !hasRubricRelevance
        ? 1
        : idx === 0
          ? (observedError ? 2 : 3)
          : idx === 1
            ? overallLevel
            : Math.max(1, overallLevel);

      return {
        criterionId: r.id,
        level: critLevel,
        independenceMode: indepMode as 'INDEPENDENT' | 'ASSISTED',
        rationale:
          isFailed || !hasRubricRelevance
            ? `La respuesta no evidenció los conceptos o procedimientos requeridos en «${r.name}».`
            : idx === 0
              ? observedError
                ? `Presentó duda inicial (${observedError}) antes de ajustar el planteamiento.`
                : 'Planteó la relación conceptual correctamente desde el inicio.'
              : idx === 1
                ? isIndependent
                  ? 'Ejecutó el procedimiento de forma autónoma sin ayudas.'
                  : `Requirió andamiaje (${hintsUsed} pista(s), ${attemptsCount} intento(s)).`
                : 'Demostró razonamiento acorde al nivel alcanzado.',
        evidenceQuotes: [textRaw.slice(0, 80)]
      };
    });

    // Cálculo aritmético 100 % determinista mediante RubricEngine (escala 0.0 a 5.0)
    const mathResult = RubricEngine.compute({
      criteriaConfigs: rub,
      rawCriterionResults: rawResults
    });

    // El evaluador heurístico offline nunca autoaprueba
    const reviewRequired = true;

    return {
      agent: 'EvaluatorAgent',
      evalMode: config.evalMode,
      independenceMode: indepMode as any,
      level: overallLevel,
      confidence,
      criterionResults: mathResult.criterionResults,
      suggestedScore: mathResult.suggestedScore,
      scale: mathResult.scale,
      rationale: isFailed || !hasRubricRelevance
        ? 'No alcanzado: la respuesta es irrelevante, evasiva o agotó los intentos sin resolver el problema.'
        : overallLevel >= 3
          ? 'Logro independiente demostrado: resolvió sin ayudas ni errores previos.'
          : 'Logro bajo condiciones asistidas: alcanzó el resultado tras recibir pistas del TutorAgent.',
      suggestedFeedback: isFailed || !hasRubricRelevance
        ? 'Es indispensable repasar los conceptos clave en el recurso visual antes de volver a intentar.'
        : overallLevel >= 3
          ? 'Excelente autonomía y precisión en el desarrollo.'
          : 'Buen trabajo completando el taller. Practica un ejercicio adicional sin pistas para consolidar tu autonomía.',
      reviewRequired
    };
  }
}
