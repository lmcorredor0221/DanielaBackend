/**
 * Verificador determinista de autenticidad de citas literales (QuoteVerifier).
 * Asegura que ninguna afirmación atribuida por el LLM al estudiante sea una invención o corrección artificial.
 */

export interface QuoteVerificationResult {
  quote: string;
  isGrounded: boolean;
  matchType: 'EXACT' | 'NORMALIZED' | 'NOT_FOUND';
  matchSnippet?: string;
  confidence: number;
}

export interface QuoteVerificationOptions {
  /** Only for a mathematical item: the entire response must equal the numeric quote. */
  allowShortNumeric?: boolean;
}

export class QuoteVerifier {
  /**
   * Normalización canónica para anclaje (grounding).
   * Aplica NFKC, minúsculas, estandariza guiones/menos, operadores aritméticos (*, /)
   * y comillas tipográficas, colapsa espacios.
   * PRESERVA operadores matemáticos (+, -, =, *, /, ^, <, >, (, )) y tildes/caracteres en español.
   */
  static normalizeForGrounding(text: string): string {
    return String(text || '')
      .normalize('NFKC')
      .toLowerCase()
      // Normalizar variantes de guión/menos al guión estándar '-'
      .replace(/[\u2212\u2013\u2014\u2015\uFE63\uFF0D]/g, '-')
      // Normalizar multiplicación
      .replace(/[\u00D7\u22C5]/g, '*')
      // Normalizar división
      .replace(/[\u00F7\u2215]/g, '/')
      // Normalizar comillas tipográficas a comillas rectas
      .replace(/[\u201C\u201D\u00AB\u00BB\u201E\u201F]/g, '"')
      .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
      // Colapsar espacios en blanco
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * @deprecated Usar normalizeForGrounding. Mantenido por compatibilidad histórica.
   */
  static normalizeText(text: string): string {
    return this.normalizeForGrounding(text);
  }

  /**
   * Determina si la cita cumple el umbral mínimo de longitud/especificidad
   * (≥3 tokens, o ≥8 caracteres, o expresión con al menos un dígito y un operador).
   */
  static meetsMinimumLength(quote: string): boolean {
    const trimmed = String(quote || '').trim();
    if (trimmed.length >= 8) return true;

    const tokens = trimmed.split(/\s+/).filter(Boolean);
    if (tokens.length >= 3) return true;

    // Expresión matemática compacta (ej: "x+2=5", "3*4", "a-b")
    const hasDigitOrVar = /[0-9a-z]/i.test(trimmed);
    const hasOperator = /[+\-*\/=<>^]/.test(trimmed);
    if (hasDigitOrVar && hasOperator && trimmed.length >= 3) return true;

    return false;
  }

  /**
   * Calcula distancia de Levenshtein entre dos cadenas cortas.
   */
  static levenshteinDistance(a: string, b: string): number {
    const an = a.length;
    const bn = b.length;
    if (an === 0) return bn;
    if (bn === 0) return an;
    const matrix: number[][] = [];
    for (let i = 0; i <= bn; i++) matrix[i] = [i];
    for (let j = 0; j <= an; j++) matrix[0][j] = j;

    for (let i = 1; i <= bn; i++) {
      for (let j = 1; j <= an; j++) {
        if (b.charAt(i - 1) === a.charAt(j - 1)) {
          matrix[i][j] = matrix[i - 1][j - 1];
        } else {
          matrix[i][j] = Math.min(
            matrix[i - 1][j - 1] + 1, // sustitución
            matrix[i][j - 1] + 1,     // inserción
            matrix[i - 1][j] + 1      // eliminación
          );
        }
      }
    }
    return matrix[bn][an];
  }

  /**
   * Verifica si una cita específica está fundamentada en el texto original.
   * Requisitos estrictos de anclaje:
   * 1. La cita debe cumplir la longitud mínima requerida.
   * 2. Debe ser una subcadena CONTIGUA en el texto original (exacta o normalizada).
   * 3. No se permiten emparejamientos permutados (bolsa de palabras eliminada).
   */
  static verifyQuote(quote: string, studentResponseRaw: string, options: QuoteVerificationOptions = {}): QuoteVerificationResult {
    const raw = String(studentResponseRaw || '').trim();
    const cleanQuote = String(quote || '').trim();

    if (!cleanQuote || !raw) {
      return { quote: cleanQuote, isGrounded: false, matchType: 'NOT_FOUND', confidence: 0 };
    }

    if (!this.meetsMinimumLength(cleanQuote)) {
      // A bare numeric answer is specific within its immutable mathematical item.
      // Full-response equality prevents '4' matching '14', prose or another step.
      const normalized = this.normalizeForGrounding(cleanQuote);
      if (options.allowShortNumeric && /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?%?$/i.test(normalized)
        && normalized === this.normalizeForGrounding(raw)) {
        return { quote: cleanQuote, isGrounded: true, matchType: raw === cleanQuote ? 'EXACT' : 'NORMALIZED', matchSnippet: raw, confidence: raw === cleanQuote ? 100 : 95 };
      }
      return { quote: cleanQuote, isGrounded: false, matchType: 'NOT_FOUND', confidence: 0 };
    }

    // 1. Verificación exacta literal (insensible a mayúsculas/minúsculas)
    if (raw.toLowerCase().includes(cleanQuote.toLowerCase())) {
      return { quote: cleanQuote, isGrounded: true, matchType: 'EXACT', matchSnippet: cleanQuote, confidence: 100 };
    }

    // 2. Verificación normalizada (operadores matemáticos y tildes preservados)
    const normRaw = this.normalizeForGrounding(raw);
    const normQuote = this.normalizeForGrounding(cleanQuote);

    if (normRaw.includes(normQuote)) {
      return { quote: cleanQuote, isGrounded: true, matchType: 'NORMALIZED', matchSnippet: normQuote, confidence: 95 };
    }

    return { quote: cleanQuote, isGrounded: false, matchType: 'NOT_FOUND', confidence: 0 };
  }

  /**
   * Audita una lista completa de citas extraídas por el LLM.
   */
  static auditQuotes(quotes: string[], studentResponseRaw: string, options: QuoteVerificationOptions = {}): {
    allValid: boolean;
    validCount: number;
    invalidCount: number;
    results: QuoteVerificationResult[];
  } {
    const results = quotes.map(q => this.verifyQuote(q, studentResponseRaw, options));
    const validCount = results.filter(r => r.isGrounded).length;
    const invalidCount = results.length - validCount;
    return {
      allValid: invalidCount === 0 && results.length > 0,
      validCount,
      invalidCount,
      results
    };
  }
}
