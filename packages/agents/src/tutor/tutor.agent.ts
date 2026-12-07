import type { TutorTurnResult, WorkshopConfigDto } from '@plataforma/contracts';
import { LearningSession } from '@plataforma/domain';

export interface TutorExecutionOptions {
  studentMessage: string;
  config: WorkshopConfigDto;
  session: LearningSession;
}

export interface OpenSubjectTutorOptions {
  studentMessage: string;
  subjectTitle: string;
  knowledgeMode?: 'STRICT_DOCS' | 'HYBRID' | 'AI_ONLY';
  sourceChunks?: Array<{ title?: string; content: string }>;
  tutorRules?: Array<{ kind?: string; rule: string }>;
  outOfScope?: string;
  conversationHistory?: Array<{ role: 'student' | 'daniela'; text: string }>;
}

export interface OpenSubjectTutorResult {
  reply: string;
  conceptDetected?: string;
  isGap: boolean;
  referencedSources?: string[];
  suggestedFollowUp?: string;
  interventionType: 'socratic_dialogue' | 'redirect_scope' | 'strict_docs_refusal' | 'greeting';
}

export class TutorAgent {
  /**
   * Pre-filtro determinista de turnos triviales (no consume tokens de LLM)
   */
  static isTrivialTurn(message: string): string | null {
    const text = message.trim().toLowerCase();
    if (/^(hola|buenas|buenos d[ií]as|buenas tardes|saludos)(\s+(profesor|profe|tutor))?[.!]*$/i.test(text)) {
      return '¡Hola! Estoy listo para acompañarte. Revisa el ejercicio en pantalla y cuéntame cómo lo piensas abordar.';
    }
    if (/^(gracias|muchas gracias|vale|ok|entendido|listo)[.!]*$/.test(text)) {
      return '¡Con gusto! Continúa con el siguiente paso cuando desees.';
    }
    return null;
  }

  /**
   * Procesa el turno de interacción del estudiante
   */
  static processTurn(opts: TutorExecutionOptions): TutorTurnResult {
    const { studentMessage, config, session } = opts;
    const currentPhase = config.phases[session.currentPhaseIndex] || config.phases[0];
    const currentItem = currentPhase?.items[session.currentItemIndex] || currentPhase?.items[0];

    // 1. Verificación del pre-filtro trivial
    const trivialReply = this.isTrivialTurn(studentMessage);
    if (trivialReply) {
      session.addMessage('ai', trivialReply);
      return {
        agent: 'TutorAgent',
        tutorMessage: trivialReply,
        interventionType: 'socratic_question',
        nextAction: 'wait_student_reply',
        observations: ['Turno trivial resuelto deterministamente sin llamada a LLM']
      };
    }

    // 2. Detección de temas fuera de alcance (Redirección pedagógica)
    const oosKeywords = String(config.outOfScope || '')
      .toLowerCase()
      .split(/,|;|\sy\s|\so\s/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 5);

    const hitOos = oosKeywords.find((k) => studentMessage.toLowerCase().includes(k));
    if (hitOos) {
      const redirectMsg = `Eso queda fuera de este taller («${hitOos}»). Volvamos al objetivo: ${config.objective}. ¿Retomamos el ejercicio actual?`;
      session.addMessage('ai', redirectMsg);
      return {
        agent: 'TutorAgent',
        tutorMessage: redirectMsg,
        interventionType: 'redirect_scope',
        nextAction: 'wait_student_reply',
        observations: [`Redirigido tema fuera de alcance: ${hitOos}`]
      };
    }

    // 3. Evaluación del intento contra el criterio esperado
    session.recordAttempt();
    const isCorrect = (currentItem?.expectedAnswerRegexes || []).some((regexStr) => {
      try {
        return new RegExp(regexStr, 'i').test(studentMessage);
      } catch {
        return false;
      }
    });

    const isIndependent = session.attemptsCount === 1 && session.hintsCount === 0;

    if (isCorrect) {
      const confirmMsg = isIndependent
        ? '¡Correcto! Lo resolviste de forma independiente y demostraste comprensión en tu procedimiento.'
        : '¡Muy bien! Llegaste a la respuesta correcta utilizando las pistas de acompañamiento.';

      session.addMessage('ai', confirmMsg);

      const result: TutorTurnResult = {
        agent: 'TutorAgent',
        tutorMessage: confirmMsg,
        interventionType: isIndependent ? 'confirm_independent' : 'confirm_assisted',
        nextAction: 'advance_phase',
        observations: [
          isIndependent ? 'Logro demostrado de forma independiente' : 'Logro demostrado bajo condiciones asistidas'
        ],
        evidenceCandidate: {
          competencyId: currentItem?.competencyId || config.competencyIds?.[0] || 'c1',
          activityPhase: currentPhase?.name || 'Fase',
          studentMessage,
          hintsUsed: session.hintsCount,
          attempts: session.attemptsCount,
          isIndependent
        }
      };

      session.resetItemProgress();
      return result;
    }

    // Caso de error: Andamiaje socrático gradual con aclaraciones y cierre sin bloqueo
    const maxHints = config.maxHints ?? 3;
    const hintMode = config.hintGenerationMode ?? 'HYBRID';
    const isEvasive = /(adrede|a prop[oó]sito|la contest[eé] mal|incorrecto|est[aá] mal|no s[eé]|me rindo|asdf|prueba|ni idea)/i.test(studentMessage);

    if (session.attemptsCount === 1) {
      const reflection = 'Gracias por mostrar tu razonamiento. ¿Qué dato concreto del enunciado podrías revisar antes de confirmar tu respuesta?';
      session.addMessage('ai', reflection);
      return {
        agent: 'TutorAgent',
        tutorMessage: reflection,
        interventionType: 'socratic_question',
        nextAction: 'wait_student_reply',
        observations: ['Primer intento incorrecto: se invita a revisar la evidencia antes de entregar una pista.']
      };
    }

    // 4. Entrega de pistas graduales según el modo configurado (TEACHER, DANIELA_AI, HYBRID)
    if (session.hintsCount < maxHints) {
      let hintText = currentItem?.hints[session.hintsCount] || 'Revisa con cuidado el enunciado y los datos.';
      if (hintMode === 'HYBRID') {
        hintText = `${hintText} Enfoca tu análisis en cómo se relacionan los datos de este paso.`;
      } else if (hintMode === 'DANIELA_AI') {
        hintText = 'Observa qué operación o concepto clave conecta tu respuesta previa con la pregunta planteada.';
      }

      session.recordHint();
      const hintReply = `💡 Pista de apoyo (${session.hintsCount}/${maxHints}): ${hintText}`;
      session.addMessage('hint', hintReply);
      return {
        agent: 'TutorAgent',
        tutorMessage: hintReply,
        interventionType: 'gradual_hint',
        nextAction: 'wait_student_reply',
        observations: [`Pista gradual ${session.hintsCount} entregada (modo: ${hintMode})`]
      };
    }

    // 5. Si el estudiante agotó los intentos o las pistas: Cierre empático sin bloqueo y registro de brecha
    if (session.attemptsCount >= 3 || session.hintsCount >= maxHints) {
      const advanceMsg = 'Has hecho un buen esfuerzo intentando este reto. Para no detener tu progreso en el taller, registraré este concepto en tu bitácora para que tu docente te brinde un refuerzo especial. ¡Continuemos con el siguiente desafío!';
      session.addMessage('ai', advanceMsg);

      const result: TutorTurnResult = {
        agent: 'TutorAgent',
        tutorMessage: advanceMsg,
        interventionType: 'scaffold_explain',
        nextAction: 'advance_phase',
        observations: [
          `Fase completada con brecha registrada tras ${session.attemptsCount} intentos y ${session.hintsCount} pistas. Escalamiento consolidado para el final del taller.`
        ],
        evidenceCandidate: {
          competencyId: currentItem?.competencyId || config.competencyIds?.[0] || 'c1',
          activityPhase: currentPhase?.name || 'Fase',
          studentMessage,
          hintsUsed: session.hintsCount,
          attempts: session.attemptsCount,
          isIndependent: false
        }
      };

      session.resetItemProgress();
      return result;
    }

    // 6. Si la respuesta es ambigua o evasiva, solicitar aclaración
    if (isEvasive) {
      const clarifMsg = `Tu respuesta parece un poco general o con dudas. ¿Te gustaría aclararla un poco más para orientarte?`;
      session.addMessage('ai', clarifMsg);
      return {
        agent: 'TutorAgent',
        tutorMessage: clarifMsg,
        interventionType: 'socratic_question',
        nextAction: 'wait_student_reply',
        observations: ['Respuesta ambigua/evasiva: se solicita aclaración']
      };
    }

    const retryMsg = 'Gracias por intentarlo. Tu respuesta aún no es correcta o le faltan elementos clave. Revisa el enunciado y el apoyo visual y vuelve a intentarlo. No te daré la solución directa todavía.';
    session.addMessage('ai', retryMsg);
    return {
      agent: 'TutorAgent',
      tutorMessage: retryMsg,
      interventionType: 'socratic_question',
      nextAction: 'wait_student_reply',
      observations: [`Intento fallido ${session.attemptsCount}`]
    };
  }

  /**
   * Procesa una consulta socrática abierta en el Tutor de Asignatura (Fase de Consulta Libre)
   */
  static processOpenSubjectTurn(opts: OpenSubjectTutorOptions): OpenSubjectTutorResult {
    const {
      studentMessage,
      subjectTitle,
      knowledgeMode = 'HYBRID',
      sourceChunks = [],
      outOfScope = '',
      tutorRules = []
    } = opts;

    const trimmed = studentMessage.trim();
    const lower = trimmed.toLowerCase();

    // 1. Saludo trivial
    if (/^(hola|buenas|buenos d[ií]as|buenas tardes|saludos)[.!]*$/i.test(lower)) {
      return {
        reply: `¡Hola! 👋 Soy Daniela, tu tutora socrática de **${subjectTitle}**. ¿Qué concepto, tema o duda de la clase te gustaría explorar o profundizar hoy?`,
        interventionType: 'greeting',
        isGap: false
      };
    }

    // 2. Control de fuera de alcance (OutOfScope)
    const oosKeywords = String(outOfScope || '')
      .toLowerCase()
      .split(/,|;|\sy\s|\so\s/)
      .map((x) => x.trim())
      .filter((x) => x.length >= 4);

    const hitOos = oosKeywords.find((k) => lower.includes(k));
    if (hitOos) {
      return {
        reply: `Ese tema («${hitOos}») queda fuera del alcance de **${subjectTitle}**. Concentrémonos en los temas oficiales del curso. ¿Sobre qué concepto del syllabus deseas indagar?`,
        interventionType: 'redirect_scope',
        isGap: false
      };
    }

    // 3. Gobernanza Cognitiva Estricta (STRICT_DOCS)
    if (knowledgeMode === 'STRICT_DOCS') {
      const hasRelevantChunk = sourceChunks.some((c) =>
        lower.split(/\s+/).some((word) => word.length > 4 && c.content.toLowerCase().includes(word))
      );
      if (sourceChunks.length > 0 && !hasRelevantChunk) {
        return {
          reply: `Ese concepto no se encuentra documentado en las fuentes oficiales aprobadas por tu docente para **${subjectTitle}**. Te recomiendo revisar la bibliografía oficial del curso o plantearle la duda en la próxima clase.`,
          interventionType: 'strict_docs_refusal',
          isGap: true
        };
      }
    }

    // 4. Detección de conceptos clave pedagógicos
    let conceptDetected = 'Consulta general';
    let socraticPrompt = '';
    const referencedSources: string[] = sourceChunks.slice(0, 2).map((c) => c.title || 'Guía oficial');

    if (/5v|volumen|variedad|velocidad|veracidad|valor/i.test(lower)) {
      conceptDetected = 'Las 5V del Big Data (Volumen vs Variedad)';
      socraticPrompt =
        `¡Excelente pregunta! Es una duda muy común al empezar con Big Data y me alegra que quieras aclararla.\n\n` +
        `En lugar de darte una definición de memoria, analicemos esta situación cotidiana:\n\n` +
        `1. Imagina una hoja de cálculo gigante con **15 millones de filas** de compras de supermercado (todas con fecha, producto y precio en columnas ordenadas).\n` +
        `2. Ahora imagina una carpeta que contiene **audios de WhatsApp** de clientes quejándose, **fotos** de recibos de compra y **mensajes de texto** en redes sociales.\n\n` +
        `De esos dos ejemplos, ¿cuál de ellos crees que representa un reto de **mucho tamaño y escala numérica (Volumen)**, y cuál representa un reto de **múltiples tipos y formatos heterogéneos de información (Variedad)**?`;
    } else if (/tabla din[aá]mica|dinamica|filas|columnas|valores/i.test(lower)) {
      conceptDetected = 'Tablas Dinámicas en Excel (Dimensiones vs Medidas)';
      socraticPrompt =
        `Para entender las tablas dinámicas con claridad, primero debemos distinguir la naturaleza de los datos:\n\n` +
        `Si tienes una lista con «Ciudad» y «Venta_Total», ¿cuál de esas dos columnas usarías para **agrupar o etiquetar** categorías, y cuál usarías para **sumar o promediar** resultados?`;
    } else if (/id|nominal|ordinal|escala|raz[oó]n|intervalo/i.test(lower)) {
      conceptDetected = 'Tipos de Datos y Escalas de Medición';
      socraticPrompt =
        `Analicemos el caso del campo identificador (ID):\n\n` +
        `Si un cliente tiene ID 100 y otro tiene ID 200, ¿tendría algún sentido para el negocio calcular un «ID promedio de 150»? ¿Qué diferencia a un número que identifica de una verdadera cantidad medible?`;
    } else if (/derivada|integral|l[ií]mite/i.test(lower)) {
      conceptDetected = 'Cálculo Diferencial e Integral';
      socraticPrompt =
        `Pensemos en la relación entre cambio y acumulación:\n\n` +
        `Si la derivada mide la tasa de cambio instantánea (como el velocímetro de un vehículo), ¿cómo interpretarías geométricamente el proceso inverso de integración sobre esa velocidad en un intervalo de tiempo?`;
    } else {
      conceptDetected = trimmed.slice(0, 40);
      socraticPrompt =
        `¡Hola! Para ayudarte a razonar sobre «${trimmed}» paso a paso:\n\n` +
        `Cuéntame primero: ¿cómo interpretarías este concepto con tus propias palabras o qué relación ves entre este tema y lo que revisaron en la última clase?`;
    }

    return {
      reply: socraticPrompt,
      conceptDetected,
      isGap: true,
      referencedSources: referencedSources.length > 0 ? referencedSources : undefined,
      interventionType: 'socratic_dialogue'
    };
  }
}
