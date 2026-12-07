export interface RedactionResult {
  redactedText: string;
  hasRedactions: boolean;
  redactionCount: number;
  replacements: Map<string, string>; // Alias -> Texto original
}

export interface KnownPiiEntities {
  studentName?: string;
  teacherName?: string;
  documentNumber?: string;
  email?: string;
}

/**
 * PiiRedactor v2: Seudonimizador de Datos Sensibles (Ley 1581 de 2012 y Circular 002/2024 SIC)
 * Reemplaza identificadores personales por tokens seguros antes de enviar datos a LLMs externos.
 * - Protege expresiones matemáticas (ej. 1234567 + 1 no es redactado).
 * - Exige prefijo/etiqueta para números de documento o formato estricto de teléfono móvil colombiano.
 * - Escapa caracteres especiales en nombres de entidades conocidas.
 */
export class PiiRedactor {
  // Regex para emails
  private static readonly EMAIL_REGEX = /[a-zA-Z0-9_.+-]+@[a-zA-Z0-9-]+\.[a-zA-Z0-9-.]+/g;
  // Regex para teléfonos móviles de Colombia (3XX XXX XXXX o 3XXXXXXXXX)
  private static readonly PHONE_REGEX = /\b(3[0-9]{2})[ -]?([0-9]{3})[ -]?([0-9]{4})\b/g;
  // Regex para documentos etiquetados explícitamente (CC, TI, NIT, cédula, doc)
  private static readonly LABELED_ID_REGEX = /\b(TI|CC|NIT|CE|cédula|cedula|identificación|identificacion|doc(?:umento)?)\s*[:#]?\s*([0-9]{6,11})\b/gi;

  /**
   * Escapa caracteres especiales para uso seguro dentro de un RegExp.
   */
  private static escapeRegex(str: string): string {
    return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  static redact(text: string, knownEntities?: KnownPiiEntities): RedactionResult {
    const replacements = new Map<string, string>();
    let result = String(text || '');
    let aliasCounter = 1;

    // 1. Reemplazo de Nombres de entidades conocidas (escapando regex)
    if (knownEntities?.studentName && knownEntities.studentName.trim().length > 2) {
      const trimmed = knownEntities.studentName.trim();
      const escaped = this.escapeRegex(trimmed);
      // Usar lookaround o verificación de límites no dependiente de \b cuando termina en signo de puntuación o corchete
      const namePattern = new RegExp(`(^|[^a-zA-Z0-9_])${escaped}(?=[^a-zA-Z0-9_]|$)`, 'gi');
      if (namePattern.test(result)) {
        const alias = `[EST_ALIAS_${aliasCounter++}]`;
        replacements.set(alias, trimmed);
        result = result.replace(namePattern, `$1${alias}`);
      }
    }

    if (knownEntities?.teacherName && knownEntities.teacherName.trim().length > 2) {
      const trimmed = knownEntities.teacherName.trim();
      const escaped = this.escapeRegex(trimmed);
      const namePattern = new RegExp(`(^|[^a-zA-Z0-9_])${escaped}(?=[^a-zA-Z0-9_]|$)`, 'gi');
      if (namePattern.test(result)) {
        const alias = `[DOC_ALIAS_${aliasCounter++}]`;
        replacements.set(alias, trimmed);
        result = result.replace(namePattern, `$1${alias}`);
      }
    }

    // Si se pasa un documento conocido explícito
    if (knownEntities?.documentNumber && knownEntities.documentNumber.trim().length >= 6) {
      const doc = knownEntities.documentNumber.trim();
      const escapedDoc = this.escapeRegex(doc);
      const docPattern = new RegExp(`\\b${escapedDoc}\\b`, 'g');
      if (docPattern.test(result)) {
        const alias = `[DOC_ID_${aliasCounter++}]`;
        replacements.set(alias, doc);
        result = result.replace(docPattern, alias);
      }
    }

    // 2. Reemplazo de Correos Electrónicos
    result = result.replace(this.EMAIL_REGEX, (match) => {
      const alias = `[EMAIL_PROTEGIDO_${aliasCounter++}]`;
      replacements.set(alias, match);
      return alias;
    });

    // 3. Reemplazo de Teléfonos Móviles Colombianos
    result = result.replace(this.PHONE_REGEX, (match) => {
      const alias = `[TEL_PROTEGIDO_${aliasCounter++}]`;
      replacements.set(alias, match);
      return alias;
    });

    // 4. Reemplazo de Documentos de Identidad ETIQUETADOS (no afecta números aislados en matemáticas)
    result = result.replace(this.LABELED_ID_REGEX, (match) => {
      const alias = `[ID_PROTEGIDO_${aliasCounter++}]`;
      replacements.set(alias, match);
      return alias;
    });

    return {
      redactedText: result,
      hasRedactions: replacements.size > 0,
      redactionCount: replacements.size,
      replacements
    };
  }

  static restore(text: string, replacements: Map<string, string>): string {
    let restored = String(text || '');
    for (const [alias, original] of replacements.entries()) {
      restored = restored.replaceAll(alias, original);
    }
    return restored;
  }
}
