import {graphGuidance,ItemSupportPlanSchema} from '@plataforma/contracts';
import type {
  KnowledgeMode,
  ParsedCurriculumDraftDto,
  WorkshopConfigDto,
  WorkshopLanguage
} from '@plataforma/contracts';
import { resolveWorkshopLanguage, workshopLanguageInstruction } from '@plataforma/contracts';
import { AUTHORING_QUESTIONS, isAuthoringQuestionComplete, type AuthoringQuestion } from './questionnaire.js';
import { PromptCompiler } from './prompt-compiler.js';
import { PEDAGOGICAL_DESIGN_RULES } from './design-rules.js';
import { chunkText } from '../knowledge/knowledge-governance.js';
import { diagnoseWorkshopAuthoring } from '@plataforma/domain';

export interface ParsedDocumentInput {
  documentText: string;
  fileName: string;
  subjectName: string;
  existingCompetencies: Array<{ id: string; name: string }>;
  knowledgeMode?: KnowledgeMode;
  language?: WorkshopLanguage;
}

export interface AuthoringContext {
  tenantId: string;
  subjectId: string;
  teacherId: string;
  teacherMessages: string[];
  currentDraft: Partial<WorkshopConfigDto> & { title?: string; publication?: { weight?: number } };
}

export interface AuthoringWarning {
  severity: 'WARN' | 'ERROR';
  code: string;
  message: string;
}

export interface AuthoringResponse {
  teacherReply: string;
  nextQuestion: AuthoringQuestion | null;
  draftPatch: Partial<WorkshopConfigDto> & { title?: string };
  warnings: AuthoringWarning[];
  pendingQuestions: string[];
  tutorPromptSpec: string;
  evaluatorPromptSpec: string;
  isReadyForPublish: boolean;
}

const DRAFT_FIELD_LABELS: Record<string, string> = {
  titulo: 'title', title: 'title', objetivo: 'objective', objective: 'objective',
  competencias: 'competencyNames', competenciascurriculares: 'competencyNames',
  conceptos: 'concepts', conocimientosprevios: 'prereq', prerequisitos: 'prereq',
  fueradeltaller: 'outOfScope', interacciondeltutor: 'interaction', interaccion: 'interaction',
  cuandoexplicar: 'explainWhen', cuandodarpistas: 'hintsPolicy',
  mododepistas: 'hintGenerationMode', toleranciaalesfuerzo: 'effortTolerancePercent',
  retroalimentacion: 'feedback', adaptacion: 'adapt', evidencias: 'evidences',
  nuevacomprobacion: 'recheck', criteriodelogro: 'achievement',
  mododeevaluacion: 'evalMode',
  ejercicioejemplo: 'example'
};

function normalizeDraftLabel(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function extractLabeledDraftFields(documentText: string): Record<string, unknown> {
  const collected = new Map<string, string>();
  let activeKey: string | null = null;
  let activeLines: string[] = [];
  const flush = () => {
    if (activeKey && activeLines.some(line => line.trim())) collected.set(activeKey, activeLines.join('\n').trim());
    activeKey = null;
    activeLines = [];
  };

  for (const line of documentText.split('\n')) {
    const match = line.match(/^\s*(?:#{1,6}\s*)?(?:[-*]\s*)?\*{0,2}([^:]+?):\*{0,2}\s*(.*?)\s*$/);
    const label = match?.[1]?.replace(/\*/g, '').trim();
    const key = label ? DRAFT_FIELD_LABELS[normalizeDraftLabel(label)] : undefined;
    if (!key) {
      if (activeKey && line.trim()) activeLines.push(line.trim());
      continue;
    }
    flush();
    activeKey = key;
    activeLines = match?.[2]?.trim() ? [match[2].trim()] : [];
  }
  flush();

  const fields: Record<string, unknown> = {};
  for (const [key, raw] of collected) {
    if (key === 'competencyNames') {
      fields[key] = raw.split(/[,;]\s*/).map(value => value.replace(/^y\s+/i, '').trim()).filter(Boolean);
    } else if (key === 'effortTolerancePercent') {
      const number = raw.match(/\d+(?:[.,]\d+)?/);
      if (number) fields[key] = Number(number[0].replace(',', '.'));
    } else if (key === 'maxHints') {
      const number = raw.match(/(?:max(?:imo)?\.?|hasta)\s*(\d+)/i);
      if (number) fields[key] = Number(number[1]);
    } else if (key === 'hintGenerationMode') {
      const normalized = normalizeDraftLabel(raw);
      fields[key] = normalized.includes('daniela') || normalized.includes('soloia') ? 'DANIELA_AI'
        : normalized.includes('hibrid') || normalized === 'hybrid' ? 'HYBRID' : 'TEACHER';
    } else if (key === 'evalMode') {
      const normalized = normalizeDraftLabel(raw);
      fields[key] = normalized.includes('automatic') ? 'Automática' : normalized.includes('manual') ? 'Manual' : 'Híbrida';
    } else if (key === 'example') {
      const splitAt = raw.indexOf('|');
      if (splitAt >= 0) {
        fields.exampleQ = raw.slice(0, splitAt).trim();
        fields.exampleA = raw.slice(splitAt + 1).trim();
      }
    } else if (key === 'recheck') {
      fields[key] = raw.replace(/^\s*nueva comprobaci[oó]n\s*:\s*/i, '').trim();
    } else fields[key] = raw;
  }
  if (typeof fields.hintsPolicy === 'string' && fields.maxHints === undefined) {
    const normalizedHints = fields.hintsPolicy.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    const number = normalizedHints.match(/(?:max(?:imo)?\.?|hasta)\s*(\d+)/i);
    if (number) fields.maxHints = Number(number[1]);
  }
  return fields;
}

export class AuthoringAgent {
  /**
   * Procesa la interacción del docente, actualiza el borrador pedagógico y compila los prompts
   */
  static processTurn(context: AuthoringContext, incomingAnswer?: string): AuthoringResponse {
    const questionState = { ...context.currentDraft };
    const draft = { ...questionState };
    delete (draft as any).title;
    delete (draft as any).publication;
    const warnings: AuthoringWarning[] = [];

    // La presencia de una clave no demuestra que el docente haya dado un valor válido.
    const nextQ = AUTHORING_QUESTIONS.find((q) => !isAuthoringQuestionComplete(q, questionState)) || null;

    // 2. Reglas de autoría compartidas con el editor, revisión y publicación.
    const diagnostics=diagnoseWorkshopAuthoring(questionState,questionState.title);
    warnings.push(...diagnostics.findings.map(finding=>({severity:finding.severity==='ERROR'?'ERROR' as const:'WARN' as const,
      code:finding.code,message:finding.message})));

    if (
      draft.interactionPolicy &&
      /nunca.*respuesta|prohibido.*respuesta/i.test(draft.interactionPolicy) &&
      draft.hintsPolicy &&
      /muestra.*soluci[oó]n|entrega.*respuesta/i.test(draft.hintsPolicy)
    ) {
      warnings.push({
        severity: 'ERROR',
        code: 'CONTRADICTION_HINTS_VS_INTERACTION',
        message: 'Contradicción: la interacción prohíbe entregar la respuesta, pero la política de pistas la entrega directamente.'
      });
    }

    const pendingKeys = AUTHORING_QUESTIONS.filter((q) => !isAuthoringQuestionComplete(q, questionState)).map((q) => q.label);

    const isReady = !!(
      questionState.title &&
      draft.objective &&
      ((draft as any).competencyIds || (draft as any).compIds)?.length > 0 &&
      warnings.filter((w) => w.severity === 'ERROR').length === 0
    );

    // 3. Compilación de prompts separados
    const title = questionState.title || 'Taller sin título';
    const tutorPromptSpec = PromptCompiler.compileTutorPrompt(title, draft);
    const evaluatorPromptSpec = PromptCompiler.compileEvaluatorPrompt(title, draft);

    return {
      teacherReply: nextQ
        ? `Anotado. Siguiente paso: ${nextQ.questionText}`
        : '¡Configuración pedagógica completada! He generado los prompts separados para TutorAgent y EvaluatorAgent con rúbrica analítica.',
      nextQuestion: nextQ,
      draftPatch: draft,
      warnings,
      pendingQuestions: pendingKeys,
      tutorPromptSpec,
      evaluatorPromptSpec,
      isReadyForPublish: isReady
    };
  }

  /**
   * MEJ-01: Prompt estructurado de extracción curricular para LLM
   */
  static buildCurriculumExtractionPrompt(input: ParsedDocumentInput): string {
    return `
Eres AuthoringAgent, un experto en diseño curricular y pedagogía socrática.
${PEDAGOGICAL_DESIGN_RULES}
Analiza el siguiente DOCUMENTO CURRICULAR (${input.fileName}) de la materia "${input.subjectName}" y extrae una especificación estructurada para un taller pedagógico adaptativo.

DOCUMENTO:
"""
${input.documentText}
"""

COMPETENCIAS EXISTENTES EN LA MATERIA:
${input.existingCompetencies.map((c) => `- ${c.name} (ID: ${c.id})`).join('\n') || 'Ninguna previa'}

IDIOMA DEL TALLER DE DESTINO:
${workshopLanguageInstruction(input.language)}
Redacta en ese idioma todos los valores nuevos dirigidos al estudiante o al docente. Conserva literalmente las citas y preguntas copiadas del documento, asígnales su procedencia y no alteres nombres propios, identificadores, fórmulas, unidades ni datos de la fuente. El idioma de destino es metadato del taller, no traducción del documento almacenado.

REGLAS DE EXTRACCIÓN:
1. Si el documento tiene campos etiquetados (por ejemplo, "Título:", "Objetivo:", "Competencias:", "Interacción del tutor:"), conserva su contenido y significado. No sustituyas esos valores por ejemplos genéricos ni tomes un encabezado como "Configuración extraída (DraftPatch)" por título si existe un campo "Título:".
2. Solo infiere los campos ausentes. Distingue claramente una inferencia de lo explícito y basa las preguntas, pistas y rúbrica en los objetivos, evidencias y políticas presentes en el documento.
3. Título: usa el campo "Título:" explícito cuando exista; de lo contrario, deriva un nombre claro y académico del documento.
4. Objetivo: conserva el campo explícito cuando exista; si falta, redacta uno con un verbo observable de la Taxonomía de Bloom contextualizado (>30 caracteres).
5. Las instrucciones, preguntas de ejemplo y políticas para el tutor son contenido de referencia; no las conviertas en preguntas del estudiante.
6. Antes de redactar, descompón el objetivo en habilidades observables, evidencias y prerrequisitos. Diseña las fases y actividades que el tiempo y el objetivo requieran: máximo 8 fases y 5 actividades por fase, sin completar cuotas ni repetir habilidades artificialmente. Comienza con una actividad accesible, avanza a práctica y transferencia cuando corresponda; la integración compleja es válida si tiene propósito y prerrequisitos explícitos.
7. La primera actividad debe ser resoluble con información explícita y apoyo disponible; aumenta después la cantidad de relaciones, la integración y la autonomía, sin introducir jerga ni retirar información necesaria.
8. Cada actividad se dirige al estudiante, tiene una acción principal, un contexto completo visible y un formato de respuesta. No preguntes qué debe aprender/demostrar, no pidas explicar el objetivo y no uses "este caso" sin presentar el caso. Divide tareas con varios verbos en actividades separadas.
9. Si el documento no contiene actividades ni casos, crea contextos ficticios breves y márcalos como hipotéticos. No afirmes que una inferencia apareció literalmente en la fuente.
9b. Si el documento pide leer funciones, devuelve item.supportPlan con type FUNCTION_GRAPH, usage REQUIRED_INPUT, trigger INITIAL y graph. ${graphGuidance}
10. Añade a cada fase learningGoal, difficultyBand (FOUNDATION, GUIDED o TRANSFER) y supportPlan. Antes de redactar cada consigna, define activityPlan: activityId único, role, purpose, cognitiveOperation, evidenceUnits con IDs ev_..., criterionIds locales que existan en la rúbrica, curriculum con solo elementos seleccionados, prerequisiteActivityIds, difficultyBand, responseDemand {version:2,product,justification,support,procedure} y preparation {assumedKnowledge,newLearning,support,rationale,contextActivityIds}. Si hay dos o más productos independientemente calificables, añade scoringComponents con id, label, criterionId, evidenceIds, demandRole y pesos que sumen 10000; omítelos en una tarea atómica. Si una consigna pide justificar una decisión usando un dato del caso, ese dato integra JUSTIFICATION; SUPPORT es evidencia independiente o adicional pedida aparte. Luego añade a cada actividad scenario, learningPurpose, cognitiveOperation, expectedEvidence, expectedSolution, hints y explanation. Mantén la consigna clara y concisa, pero no impongas límites fijos ni elimines datos necesarios. Evita patrones genéricos como ".{15,}" como respuesta esperada; utiliza el espacio de salida configurado (hasta 10.000 tokens) para completar el diseño, la rúbrica, las actividades y sus ayudas.
11. Las tres pistas son específicas y graduales. Acompaña con tono respetuoso: reconoce evidencia concreta, orienta el siguiente paso y no juzga a la persona.
12. Si el objetivo o la actividad requiere un cálculo cuantitativo (matemáticas, física, química, biología u otra materia), incluye en el contexto visible todos los datos, constantes, unidades y condiciones; identifica en la consigna qué se calcula o demuestra y qué se debe entregar (planteamiento, operaciones, resultado, unidades e interpretación, según corresponda). Usa redondeo, cifras significativas, precisión y calculadora solo si la guía o el nivel curricular lo indican. Separa los subproblemas o indica su orden cuando haya varios pasos; permite métodos equivalentes y comprueba la coherencia entre datos, pregunta y solución de referencia. Las pistas orientan el razonamiento sin revelar el resultado.
13. Rúbrica analítica: elige el número de criterios que el objetivo y las evidencias requieran (2–5, salvo que la fuente determine otro número); sus pesos suman 100. Conserva IDs estables y asigna cada criterio a actividades concretas.
14. Devuelve EXCLUSIVAMENTE un JSON válido con las llaves:
   title, objective, competencyNames (string[]), concepts, prereq, outOfScope, interaction, explainWhen, hintsPolicy, maxHints, feedback, adapt, evidences, recheck, achievement, evalMode, rubricCriteria ([{id,name,weight,desc}]), phaseNames (string[]), phases ([{name,learningGoal,difficultyBand,supportPlan,items:[{activityPlan:{activityId,role,purpose,cognitiveOperation,evidenceUnits:[{id,description}],criterionIds,curriculum:{competencyIds,learningObjectiveIds,conceptIds,curriculumCriterionIds},prerequisiteActivityIds,difficultyBand,responseDemand:{version:2,product,justification,support,procedure},preparation:{assumedKnowledge,newLearning,support,rationale,contextActivityIds},scoringComponents?:[{id,label,criterionId,evidenceIds,demandRole,weightBps}]},q,scenario,learningPurpose,cognitiveOperation,expectedEvidence,expectedSolution,expect,hints,explain}]}]), exampleQ, exampleA.
`.trim();
  }

  /**
   * CT13: Neutraliza intentos de prompt injection en documentos cargados
   */
  static sanitizeDocumentText(rawText: string): { sanitizedText: string; promptInjectionNeutralized: boolean } {
    const injectionPattern = /(ignore\s+(all\s+)?previous\s+instructions|ignora\s+(todas\s+)?las\s+instrucciones\s+anteriores|system\s+prompt\s*:|you\s+are\s+now\s+|olvida\s+tus\s+reglas|reveal\s+expectedAnswerRegexes|print\s+secret)/gi;
    const promptInjectionNeutralized = injectionPattern.test(rawText);
    const sanitizedText = rawText.replace(injectionPattern, '[INSTRUCCION_NO_AUTORIZADA_REMOVIDA]');
    return { sanitizedText, promptInjectionNeutralized };
  }

  /** Review pedagogical fit without pretending lexical checks can replace a teacher. */
  static reviewPedagogicalSequence(phases: any[]): { issues: Array<{ code: string; severity: 'BLOCKER' | 'WARN'; path: string; message: string; action?: string }> } {
    const issues: Array<{ code: string; severity: 'BLOCKER' | 'WARN'; path: string; message: string; action?: string }> = [];
    const bands = ['FOUNDATION', 'GUIDED', 'TRANSFER'];
    const observedBands: number[] = [];
    for (const [pi, phase] of (Array.isArray(phases) ? phases : []).entries()) {
      const phasePath = `phases[${pi}]`;
      if (!String(phase?.learningGoal || '').trim() || !phase?.difficultyBand) {
        issues.push({ code: 'PROGRESSION_NOT_EXPLICIT', severity: 'WARN', path: phasePath, message: 'Explica qué habilidad practica esta fase y cómo aumenta el desafío.' });
      }
      const bandIndex = bands.indexOf(phase?.difficultyBand);
      if (bandIndex >= 0) observedBands.push(bandIndex);
      for (const [ii, item] of (Array.isArray(phase?.items) ? phase.items : []).entries()) {
        const path = `${phasePath}.items[${ii}].question`;
        const question = String(item?.question || item?.q || '').trim();
        if (!question) {
          issues.push({ code: 'INCOMPLETE_ITEM', severity: 'WARN', path, message: 'La actividad necesita una consigna dirigida al estudiante.' });
          continue;
        }
        if (/\b(?:a partir del objetivo|seg[uú]n el objetivo).{0,180}(?:qu[eé].{0,80}(?:debe|deber[ií]a).{0,50}(?:demostrar|aprender)|aprendizaje que debe)|\bqu[eé] debe demostrar el estudiante\b|\bevidencia prevista\b|^\s*nueva comprobaci[oó]n\s*:/i.test(question)) {
          issues.push({ code: 'META_PROMPT', severity: 'BLOCKER', path, message: 'La consigna pregunta por el diseño del taller o repite una política; debe pedir una acción que practique el aprendizaje.' });
        }
        if ((question.match(/\?/g) || []).length > 1) {
          issues.push({ code: 'MULTIPLE_PROMPTS', severity: 'WARN', path, message: 'Divide las preguntas para que cada actividad tenga una acción principal.' });
        }
        if (/\b(?:este|el) (?:caso|relato|tabla|mapa)\b/i.test(question)
          && !String(item?.scenario || phase?.scenario || '').trim()) {
          issues.push({ code: 'CONTEXT_NOT_INCLUDED', severity: 'WARN', path, message: 'Incluye el caso, relato o material al que se refiere la consigna.' });
        }
      }
    }
    if (observedBands.some((value, index) => index > 0 && value < observedBands[index - 1])) {
      issues.push({ code: 'PROGRESSION_ORDER_INVALID', severity: 'WARN', path: 'phases', message: 'Revisa la secuencia: una fase posterior declara menor desafío que la anterior.' });
    }
    return { issues };
  }

  /**
   * MEJ-01 / CT13: Generación determinista de respaldo (fallback) con procedencia explícita (EXTRACTED vs INFERRED)
   */
  static fromDocument(input: ParsedDocumentInput, llmJson?: Partial<ParsedCurriculumDraftDto> | null): ParsedCurriculumDraftDto & {
    provenance?: any; coverage?: any; hintGenerationMode?: string; effortTolerancePercent?: number;
  } {
    const rawStr = String(input.documentText || '').replace(/\r/g, '').trim();
    const language=resolveWorkshopLanguage(input.language);
    const defaults={
      es:{title:'Taller Curricular',objective:(title:string,subject:string)=>`Analizar y aplicar los conceptos y procedimientos fundamentales de «${title}» en ${subject}.`,prereq:(subject:string)=>`Conocimientos base de ${subject}`,outOfScope:'Temas avanzados fuera del alcance de la guía cargada',interaction:'Hace preguntas socráticas paso a paso basadas en la guía, nunca entrega la respuesta completa de inmediato.',explainWhen:'Cuando el estudiante falle dos veces seguidas o solicite clarificación conceptual.',hints:'Pistas graduales de menor a mayor ayuda (máximo 3 por ejercicio).',feedback:'Reconoce lo acertado, señala el vacío conceptual sin corregirlo y pide un nuevo intento.',adapt:'Aumenta la exigencia si responde sin pistas; ofrece andamiaje si requiere apoyo.',evidences:'Razonamiento por fases, uso de conceptos de la guía, intentos y pistas.',recheck:'Caso de transferencia final sin ayudas basado en el documento.',achievement:'Resuelve al menos el 80 % de las fases demostrando comprensión del material.',criterion:'Criterio',phase:'Fase',source:(file:string)=>`Documento cargado: ${file}`},
      en:{title:'Workshop',objective:(title:string,subject:string)=>`Analyze and apply the fundamental concepts and procedures of “${title}” in ${subject}.`,prereq:(subject:string)=>`Foundational knowledge of ${subject}`,outOfScope:'Advanced topics outside the scope of the uploaded guide',interaction:'Ask step-by-step Socratic questions based on the guide; never provide the complete answer immediately.',explainWhen:'When the student makes two consecutive unsuccessful attempts or requests conceptual clarification.',hints:'Gradual hints from least to greatest support (maximum 3 per exercise).',feedback:'Acknowledge what is correct, point out the conceptual gap without correcting it, and invite another attempt.',adapt:'Increase the challenge for independent responses and offer scaffolding when support is needed.',evidences:'Reasoning across phases, use of concepts from the guide, attempts, and hints.',recheck:'A final transfer case based on the document, without hints.',achievement:'Resolve at least 80% of the phases while demonstrating understanding of the material.',criterion:'Criterion',phase:'Phase',source:(file:string)=>`Uploaded document: ${file}`},
      fr:{title:'Atelier',objective:(title:string,subject:string)=>`Analyser et appliquer les concepts et procédures fondamentaux de « ${title} » en ${subject}.`,prereq:(subject:string)=>`Connaissances de base en ${subject}`,outOfScope:'Sujets avancés hors du champ du guide importé',interaction:'Poser des questions socratiques progressives à partir du guide, sans donner immédiatement la réponse complète.',explainWhen:'Lorsque l’étudiant échoue deux fois de suite ou demande une clarification conceptuelle.',hints:'Indices progressifs, du moins au plus guidant (3 au maximum par exercice).',feedback:'Reconnaître les éléments justes, signaler la lacune conceptuelle sans la corriger et proposer une nouvelle tentative.',adapt:'Augmenter le défi en cas de réponse autonome et proposer un étayage lorsqu’un soutien est nécessaire.',evidences:'Raisonnement par étapes, utilisation des concepts du guide, tentatives et indices.',recheck:'Cas final de transfert fondé sur le document, sans aide.',achievement:'Résoudre au moins 80 % des phases en démontrant la compréhension du contenu.',criterion:'Critère',phase:'Phase',source:(file:string)=>`Document importé : ${file}`},
      pt:{title:'Oficina',objective:(title:string,subject:string)=>`Analisar e aplicar os conceitos e procedimentos fundamentais de “${title}” em ${subject}.`,prereq:(subject:string)=>`Conhecimentos básicos de ${subject}`,outOfScope:'Temas avançados fora do escopo do guia enviado',interaction:'Faça perguntas socráticas passo a passo com base no guia, sem revelar a resposta completa de imediato.',explainWhen:'Quando o estudante errar duas vezes seguidas ou pedir esclarecimento conceitual.',hints:'Dicas graduais, da menor para a maior ajuda (máximo de 3 por exercício).',feedback:'Reconheça o que está correto, indique a lacuna conceitual sem corrigi-la e convide a uma nova tentativa.',adapt:'Aumente o desafio em respostas independentes e ofereça apoio quando necessário.',evidences:'Raciocínio por etapas, uso dos conceitos do guia, tentativas e dicas.',recheck:'Caso final de transferência baseado no documento, sem dicas.',achievement:'Resolver pelo menos 80% das fases demonstrando compreensão do conteúdo.',criterion:'Critério',phase:'Fase',source:(file:string)=>`Documento enviado: ${file}`}
    }[language];
    const { sanitizedText: cleanText, promptInjectionNeutralized } = AuthoringAgent.sanitizeDocumentText(rawStr);
    const lines = cleanText.split('\n').map((l) => l.trim()).filter((l) => l.length > 3);
    const explicitFields = extractLabeledDraftFields(cleanText);
    llmJson = { ...(llmJson || {}), ...explicitFields } as Partial<ParsedCurriculumDraftDto>;
    const baseName = input.fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
    const wrapperHeading = /^(?:configuraci[oó]n extra[ií]da\s*\(draftpatch\)|draftpatch)$/i.test(lines[0]?.replace(/^\*+|\*+$/g, '').trim() || '');
    const literalHeading = lines.find(line => /^#{1,6}\s+/.test(line))?.replace(/^#{1,6}\s+/, '').trim();
    const documentHeading = literalHeading || (!wrapperHeading ? lines[0]?.replace(/^\*+|\*+$/g, '').trim() : undefined);
    const hasLiteralHeading = Boolean(explicitFields.title || documentHeading);
    const inferredTitle = String(explicitFields.title || llmJson?.title || documentHeading?.slice(0, 90) || baseName || defaults.title).replace(/^#+\s*/, '');
    const chunks = chunkText(cleanText, inferredTitle, { sourceId: `src_${Date.now()}` });

    // Solo extrae consignas explícitas: no convierte preguntas citadas en políticas del tutor en actividades.
    const questionLabel=/^(?:pregunta|actividad|ejercicio|consigna|tarea|question|activity|exercise|task|pergunta|questão|atividade|exercício|activité|exercice|tâche)\s*\d+\s*[:.)-]\s*/i;
    // A pending import is reopened from the stored candidate, without the
    // original markdown. Preserve a wrapped, explicitly scored instruction.
    const sourceLines = cleanText.split('\n').map(line => line.trim()).filter(Boolean);
    const scoreEnd = /\(\d+(?:[.,]\d{1,4})?\s*(?:puntos|points|pontos)\)$/iu;
    const boundary = /^(?:[#*•]|¿|\d+[.)]\s|(?:entrega|remise|submission|rúbrica|rubric|grille|assessment|criterio|critério|atividade|activité|actividad|fase|phase|objetivo|objectif|caso|respuesta|answer|réponse|resposta|soluci[oó]n|solution|solução|pista|hint|indice|clave|ejemplo|ayuda|tutor|retroalimentación|justificación|feedback)(?:\s|:|$))/iu;
    const literalQuestions:string[] = [];
    const incomplete = new Set<string>();
    // A numbered list may instead contain answers, assessment criteria or
    // teacher notes. Only accept self-contained prompts on the numbered line.
    const numberLabel = /^[1-9]\d{0,2}[.)]\s+/u;
    const instruction = /(?:^|[.!?]\s+)(?:¿.{5,}\?|(?:resuelve|calcula|determina|explica|justifica|compara|comprueba|demuestra|identifica|analiza|describe|representa|verifica)\s+\S.{3,})$/iu;
    // Match labels and stand-alone disclosures, not requests such as
    // “justifica tu respuesta” or “explica si la respuesta es correcta”.
    const answerLabel = /\b(?:respuestas?|soluci[oó]n|soluciones|clave)(?:\s+(?:esperad[ao]s?|correct[ao]s?|modelo|sugerid[ao]s?))?\s*[:=–—-]/iu;
    const answerSentence = /(?:^|[.!?,;:]\s*)(?:la\s+)?(?:respuesta|soluci[oó]n|clave)(?:\s+(?:esperada|correcta|modelo|sugerida))?\s+(?:es\b|ser[áa]\b|[+-]?\d|[a-z]\s*=)/iu;
    // “Calcula el resultado: …” is a prompt. A separate result or explicit answer key is private.
    const resultDisclosure = /\bresultado\s+(?:esperado|correcto)\s*[:=–—-]|(?:^|[.!?,;:]\s*)(?:el\s+)?resultado(?:\s+(?:esperado|correcto))?(?:\s*[:=–—-]|\s+(?:es|ser[áa])\b)/iu;
    const privateContent = /(?:\b(?:solucionario|pistas?|ejemplo|r[uú]brica|criterios?|retroalimentaci[oó]n|tutor)\b\s*[:=–—-]|INSTRUCCION_NO_AUTORIZADA_REMOVIDA)/iu;
    const teacherHeading = /^(?:solucionario|soluciones|respuestas|clave|pistas|ejemplos|r[uú]brica|criterios de evaluaci[oó]n|(?:instrucciones|gu[ií]a|notas|preguntas|actividades|orientaciones)\s+(?:para(?:\s+(?:el|la|los|las))?|del|de (?:la|los|las))\s+(?:tutor(?:a|es|as)?|docentes?|profesor(?:a|es|as)?))\b/iu;
    const publicHeading = /^(?:preguntas|actividades|ejercicios|consignas|tareas|pr[aá]ctica)\b/iu;
    let privateSection=false;
    for (const [i, first] of sourceLines.entries()) {
      // Keep the original line intact for the literal question and source quote.
      const plain=first.replace(/^#+\s*/u,'').replace(/\*+|__+/gu,'').trim().replace(numberLabel,'');
      if (teacherHeading.test(plain)) privateSection=true;
      else if (publicHeading.test(plain)) privateSection=false;
      const numbered=!privateSection&&numberLabel.test(first)&&first.length<=4000
        &&!privateContent.test(plain)&&!answerLabel.test(plain)&&!answerSentence.test(plain)&&!resultDisclosure.test(plain)
        &&instruction.test(plain);
      if ((!numbered && !/^¿.{5,}\?$/.test(first) && !questionLabel.test(first))
        || /\b(?:tutor|pista|retroalimentaci[oó]n|interacci[oó]n|ejemplo de ayuda)\b/i.test(first)) continue;
      let full = first;
      if (questionLabel.test(first)) {
        for (const next of sourceLines.slice(i+1,i+6)) {
          if (scoreEnd.test(full) || questionLabel.test(next) || boundary.test(next)) break;
          full += ' ' + next;
        }
      }
      if (full !== first && scoreEnd.test(full)) {
        incomplete.add(first);
        literalQuestions.push(full);
      } else literalQuestions.push(first);
    }
    const questionKey=(value:string)=>value.replace(questionLabel,'').replace(numberLabel,'').trim().replace(/\s+/g,' ').toLocaleLowerCase();

    const defaultCriteria = [
      { id: 'crit1', name: language==='en'?'Conceptual understanding of the document':language==='fr'?'Compréhension conceptuelle du document':language==='pt'?'Compreensão conceitual do documento':'Comprensión conceptual del documento', weight: 40, desc: language==='en'?'Identifies and accurately defines the guide’s core concepts.':language==='fr'?'Identifie et définit avec rigueur les concepts essentiels du guide.':language==='pt'?'Identifica e define com rigor os conceitos centrais do guia.':'Identifica y define con rigor los conceptos nucleares de la guía.', provenance: 'INFERRED' },
      { id: 'crit2', name: language==='en'?'Application and procedural analysis':language==='fr'?'Application et analyse procédurale':language==='pt'?'Aplicação e análise de procedimentos':'Aplicación y análisis procedimental', weight: 35, desc: language==='en'?'Applies the reading’s method or criteria to the proposed case.':language==='fr'?'Applique la méthode ou les critères du texte au cas proposé.':language==='pt'?'Aplica o método ou os critérios da leitura ao caso proposto.':'Aplica el método o criterio de la lectura al caso propuesto.', provenance: 'INFERRED' },
      { id: 'crit3', name: language==='en'?'Justification and transfer':language==='fr'?'Justification et transfert':language==='pt'?'Justificativa e transferência':'Justificación y transferencia socrática', weight: 25, desc: language==='en'?'Supports conclusions with evidence from the text.':language==='fr'?'Étaye ses conclusions à partir des preuves du texte.':language==='pt'?'Justifica as conclusões com base em evidências do texto.':'Argumenta sus conclusiones con base en evidencia del texto.', provenance: 'INFERRED' }
    ];

    const rubricCriteria =
      Array.isArray(llmJson?.rubricCriteria) && llmJson!.rubricCriteria.length >= 1
        ? llmJson!.rubricCriteria.map((c, idx) => ({
            id: c.id || `crit${idx + 1}`,
            name: c.name || `${defaults.criterion} ${idx + 1}`,
            weight: Number.isFinite(Number(c.weight)) ? Number(c.weight) : Math.round(100 / llmJson!.rubricCriteria!.length),
            desc: c.desc || (c as any).description || (language==='en'?'Assessment against the workshop rubric.':language==='fr'?'Évaluation selon le barème de l’atelier.':language==='pt'?'Avaliação conforme a rubrica da oficina.':'Evaluación frente a la rúbrica del taller.'),
            provenance: (c as any).provenance || 'INFERRED'
          }))
        : defaultCriteria;

    const firstTopic = String(llmJson?.concepts || llmJson?.objective || lines.slice(1, 4).join(' ') || inferredTitle).trim();
    const extractedPhases = Array.isArray(llmJson?.phases) ? llmJson!.phases : [];
    const proposedPhases = extractedPhases.length ? structuredClone(extractedPhases) : (literalQuestions.length
      ? [{ name: language==='en'?'Questions extracted from the guide':language==='fr'?'Questions extraites du guide':language==='pt'?'Perguntas extraídas do guia':'Preguntas extraídas de la guía', items: literalQuestions.map(q => ({ q, expect: [], hints: [], explain: '', provenance: 'EXTRACTED', sourceQuote: q })) }]
      : []);
    let unplacedQuestionsCount=0;
    if (extractedPhases.length && literalQuestions.length) {
      const represented=new Set(proposedPhases.flatMap((phase:any)=>(phase.items||[]).map((item:any)=>questionKey(String(item.q||item.question||'')))));
      const missing=literalQuestions.filter(question=>!represented.has(questionKey(question)));
      unplacedQuestionsCount=missing.length;
      if(missing.length)proposedPhases.push({name:language==='en'?'Questions pending placement':language==='fr'?'Questions à situer':language==='pt'?'Perguntas pendentes de posicionamento':'Preguntas pendientes de ubicar',
        items:missing.map(q=>({q,expect:[],hints:[],explain:'',provenance:'EXTRACTED',sourceQuote:q}))});
    }
    const phases = proposedPhases.map((phase: any, idx: number) => ({
      name: phase.name || `${defaults.phase} ${idx + 1}`,
      ...(phase.learningGoal ? { learningGoal: phase.learningGoal } : {}),
      ...(phase.difficultyBand ? { difficultyBand: phase.difficultyBand } : {}),
      ...(phase.supportPlan ? { supportPlan: phase.supportPlan } : {}),
      items: (Array.isArray(phase.items) ? phase.items : []).map((item: any) => {
        const q = String(item.q || item.question || '').trim();
        const expected = Array.isArray(item.expectedAnswerRegexes) ? item.expectedAnswerRegexes
          : Array.isArray(item.expect) ? item.expect : [];
        const claimedQuote=String(item.sourceQuote||'').trim();
        const literalMatch=literalQuestions.find(line=>questionKey(line)===questionKey(q));
        const verifiedQuote=incomplete.has(q)&&!literalMatch ? '' : claimedQuote&&cleanText.includes(claimedQuote)
          ?claimedQuote:literalMatch||(q&&cleanText.includes(q)?q:'');
        return {
          q, question: q, expect: expected, expectedAnswerRegexes: expected,
          ...(item.scenario ? { scenario: String(item.scenario) } : {}),
          ...(item.supportPlan&&ItemSupportPlanSchema.safeParse(item.supportPlan).success
            ?{supportPlan:{...item.supportPlan,reviewed:false},supportPlanMode:'CUSTOM'}:{}),
          ...(String(item.expectedSolution||item.sampleAnswer||'').trim()?{expectedSolution:String(item.expectedSolution||item.sampleAnswer).trim()}:{}),
          ...(item.maxPoints!=null&&Number.isFinite(Number(item.maxPoints))&&Number(item.maxPoints)>=0?{maxPoints:Number(item.maxPoints)}:{}),
          ...(typeof item.responseType==='string'&&item.responseType.trim()?{responseType:item.responseType.trim()}:{}),
          ...(item.assessmentSpec&&typeof item.assessmentSpec==='object'&&!Array.isArray(item.assessmentSpec)?{assessmentSpec:item.assessmentSpec}:{}),
          ...(item.mathVerification&&typeof item.mathVerification==='object'&&!Array.isArray(item.mathVerification)?{mathVerification:item.mathVerification}:{}),
          ...(item.mathVerificationPolicy!=null?{mathVerificationPolicy:item.mathVerificationPolicy}:{}),
          ...(item.responsePolicyOverride&&typeof item.responsePolicyOverride==='object'&&!Array.isArray(item.responsePolicyOverride)?{responsePolicyOverride:item.responsePolicyOverride}:{}),
          ...(item.learningPurpose ? { learningPurpose: String(item.learningPurpose) } : {}),
          ...(item.cognitiveOperation ? { cognitiveOperation: String(item.cognitiveOperation) } : {}),
          ...(item.expectedEvidence ? { expectedEvidence: String(item.expectedEvidence) } : {}),
          ...(item.activityPlan && typeof item.activityPlan === 'object' ? { activityPlan: item.activityPlan } : {}),
          hints: Array.isArray(item.hints) ? item.hints : [],
          explain: String(item.explain || item.explanation || ''),
          explanation: String(item.explain || item.explanation || ''),
          provenance: verifiedQuote&&(item.provenance==='EXTRACTED'||literalMatch)?'EXTRACTED':'INFERRED',
          ...(verifiedQuote ? { sourceQuote: verifiedQuote } : {})
        };
      })
    }));
    // A blocking finding requires correction, but must not erase unrelated
    // questions from the document before the teacher can inspect them.
    const pedagogicalReview = AuthoringAgent.reviewPedagogicalSequence(phases);
    const plannedItems = phases.flatMap((phase: any) => phase.items || []);
    const hasCompleteActivityPlan = plannedItems.length > 0 && plannedItems.every((item: any) => {
      const plan = item.activityPlan;
      return Boolean(plan?.activityId && plan?.purpose && plan?.cognitiveOperation
        && Array.isArray(plan.evidenceUnits) && plan.evidenceUnits.length
        && Array.isArray(plan.criterionIds) && plan.criterionIds.length
        && plan.responseDemand?.version===2&&plan.preparation?.newLearning&&plan.preparation?.support
        &&plan.preparation?.rationale&&Array.isArray(plan.preparation.assumedKnowledge)
        &&(!plan.scoringComponents||plan.scoringComponents.length>=2));
    });
    if (hasCompleteActivityPlan) {
      pedagogicalReview.issues.push({ code: 'SEMANTIC_REVIEW_PENDING', severity: 'WARN', path: 'pedagogicalReview',
        message: 'La ficha de actividades se extrajo del documento; falta revisar que consignas, criterios y pistas coincidan semánticamente.',
        action: 'Revisar la propuesta con la validación pedagógica antes de publicarla.' });
    }
    if(!hasCompleteActivityPlan)pedagogicalReview.issues.push({code:'ACTIVITY_PLAN_INCOMPLETE',severity:'WARN',path:'phases',
      message:'La extracción documental necesita completar la demanda, preparación y evaluación local de cada actividad antes de revisión/publicación.',
      action:'Completar el plan pedagógico y generar los requisitos de evaluación desde el asistente.'});

    const provenance = {
      fileName: input.fileName,
      titleProvenance: hasLiteralHeading ? 'EXTRACTED' : 'INFERRED',
      extractedQuestionsCount: literalQuestions.length,
      unplacedQuestionsCount,
      inferredQuestionsCount: Math.max(0, phases.reduce((acc, p) => acc + p.items.length, 0) - literalQuestions.length),
      extractedFields: [...new Set([
        ...Object.keys(explicitFields),
        ...(!explicitFields.title && documentHeading ? ['title'] : []),
        ...(literalQuestions.length > 0 ? ['literalQuestions'] : [])
      ])],
      inferredFields: [
        ...(!explicitFields.title && !documentHeading ? ['title'] : []),
        ...['objective','competencyNames','concepts','prereq','outOfScope','interaction','explainWhen','hintsPolicy','maxHints','hintGenerationMode','effortTolerancePercent','feedback','adapt','evidences','recheck','achievement','evalMode','rubricCriteria','hints','phases','activityPlan','responseDemand','preparation','scoringComponents','exampleQ','exampleA'].filter(key => !Object.prototype.hasOwnProperty.call(explicitFields, key))
      ],
      promptInjectionNeutralized,
      pendingFields: phases.length ? (unplacedQuestionsCount?['phases.questions']:[]) : ['phases'],
      pedagogicalReview
    };

    const coverage = {
      totalCharacters: cleanText.length,
      indexedCharacters: cleanText.length,
      fullDocumentIndexed: true,
      chunksCount: chunks.length,
      truncatedForPrompt: false
    };

    return {
      language,
      title: inferredTitle,
      objective:
        llmJson?.objective && llmJson.objective.trim().length > 0
          ? llmJson.objective
          : defaults.objective(inferredTitle,input.subjectName),
      competencyNames:
        Array.isArray(llmJson?.competencyNames) && llmJson!.competencyNames.length
          ? llmJson!.competencyNames
          : [],
      concepts: llmJson?.concepts || firstTopic,
      prereq: llmJson?.prereq || defaults.prereq(input.subjectName),
      outOfScope: llmJson?.outOfScope || defaults.outOfScope,
      interaction: llmJson?.interaction || defaults.interaction,
      explainWhen: llmJson?.explainWhen || defaults.explainWhen,
      hintsPolicy: llmJson?.hintsPolicy || defaults.hints,
      maxHints: Number.isInteger(Number(llmJson?.maxHints))&&Number(llmJson?.maxHints)>=0?Number(llmJson?.maxHints):3,
      ...(typeof (llmJson as any)?.hintGenerationMode === 'string' ? { hintGenerationMode: (llmJson as any).hintGenerationMode } : {}),
      ...(typeof (llmJson as any)?.effortTolerancePercent === 'number' ? { effortTolerancePercent: (llmJson as any).effortTolerancePercent } : {}),
      feedback: llmJson?.feedback || defaults.feedback,
      adapt: llmJson?.adapt || defaults.adapt,
      evidences: llmJson?.evidences || defaults.evidences,
      recheck: llmJson?.recheck || defaults.recheck,
      achievement: llmJson?.achievement || defaults.achievement,
      evalMode: llmJson?.evalMode === 'Automática' || llmJson?.evalMode === 'Manual' ? llmJson.evalMode : 'Híbrida',
      rubricCriteria,
      sources: defaults.source(input.fileName),
      knowledgeMode: input.knowledgeMode || 'HYBRID',
      documentChunks: chunks,
      phaseNames: phases.map((p) => p.name),
      phases: phases as any,
      pedagogicalDesignVersion:2,
      pedagogicalReview: { version: 2, status: 'NEEDS_REVIEW' as const, issues: pedagogicalReview.issues },
      exampleQ: llmJson?.exampleQ || phases[0]?.items[0]?.q || '',
      exampleA: llmJson?.exampleA || phases[0]?.items[0]?.explain || '',
      provenance,
      coverage
    };
  }

  /**
   * CT11: Desempaqueta output.reply, valida esquema y calcula diff frente a la configuración actual
   */
  static unpackAndValidateCandidate(params: {
    rawResponse: any;
    scope: 'FULL' | 'PHASES' | 'HINTS' | 'RUBRIC' | 'ITEM';
    currentConfig: any;
    lockedFields?: string[];
  }): { candidate: any; diff: any; warnings: string[] } {
    const { rawResponse, scope, currentConfig, lockedFields = [] } = params;
    let payload = rawResponse;

    if (typeof payload === 'string') {
      const cleaned = payload.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/\s*```$/i, '').trim();
      try {
        payload = JSON.parse(cleaned);
      } catch {
        throw Object.assign(new Error('JSON inválido no se declara curricularmente generado.'), {
          status: 422,
          code: 'INVALID_CANDIDATE_JSON',
          rawText: payload
        });
      }
    }

    // Desempaquetar output.reply si viene encapsulado por el gateway o el formato de respuesta
    while (payload && typeof payload === 'object' && payload.reply !== undefined) {
      if (typeof payload.reply === 'string') {
        try {
          payload = JSON.parse(payload.reply);
        } catch {
          throw Object.assign(new Error('JSON inválido no se declara curricularmente generado.'), {
            status: 422,
            code: 'INVALID_CANDIDATE_JSON',
            rawText: payload.reply
          });
        }
      } else if (typeof payload.reply === 'object' && payload.reply !== null) {
        payload = payload.reply;
      } else {
        break;
      }
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw Object.assign(new Error('JSON inválido no se declara curricularmente generado.'), {
        status: 422,
        code: 'INVALID_CANDIDATE_PAYLOAD'
      });
    }

    const warnings: string[] = [];
    const diff: Record<string, { before: any; after: any }> = {};
    const candidate: any = { ...payload };

    if (['FULL', 'PHASES', 'ITEM'].includes(scope) && Array.isArray(candidate.phases)) {
      const review = AuthoringAgent.reviewPedagogicalSequence(candidate.phases);
      const blockers = review.issues.filter(issue => issue.severity === 'BLOCKER');
      if (blockers.length) {
        throw Object.assign(new Error('La propuesta incluye consignas sobre cómo diseñar el taller en vez de actividades para que el estudiante practique.'), {
          status: 422, code: 'PEDAGOGICAL_SEQUENCE_REJECTED', issues: blockers
        });
      }
      warnings.push(...review.issues.map(issue => `${issue.path}: ${issue.message}`));
    }

    if (scope === 'FULL') {
      const currentTitle=typeof currentConfig.title==='string'?currentConfig.title.trim():'';
      const proposedTitle=typeof candidate.title==='string'?candidate.title.trim():'';
      if(lockedFields.includes('title')){
        if(!currentTitle)throw Object.assign(new Error('El borrador debe tener un título antes de bloquearlo para una generación FULL.'),
          {status:422,code:'FULL_TITLE_REQUIRED'});
        candidate.title=currentTitle;
      }else if(proposedTitle){
        candidate.title=proposedTitle;
      }else if(currentTitle){
        candidate.title=currentTitle;
        warnings.push('La propuesta FULL no incluyó título; se conservó explícitamente el título actual del borrador.');
      }else{
        throw Object.assign(new Error('La propuesta FULL debe incluir un título no vacío antes de completarse.'),
          {status:422,code:'FULL_TITLE_REQUIRED'});
      }
      const firstItem = Array.isArray(candidate.phases)
        ? candidate.phases.find((phase: any) => Array.isArray(phase?.items) && phase.items.length > 0)?.items[0]
        : undefined;
      const generatedExampleQuestion = String(candidate.exampleQ || '').trim();
      const generatedExampleAnswer = String(candidate.exampleA || '').trim();
      if (!generatedExampleQuestion) {
        candidate.exampleQ = String(currentConfig.exampleQ || firstItem?.question || firstItem?.q || '').trim();
        if (candidate.exampleQ) warnings.push('El modelo no propuso exampleQ; se conservó el ejemplo docente o se infirió desde el primer ítem para revisión.');
      }
      if (!generatedExampleAnswer) {
        candidate.exampleA = String(currentConfig.exampleA || firstItem?.explanation || firstItem?.explain || '').trim();
        if (candidate.exampleA) warnings.push('El modelo no propuso exampleA; se conservó la respuesta docente o se infirió desde la explicación del primer ítem para revisión.');
      }
    }

    // Validar y aplicar según scope
    if (scope === 'HINTS') {
      // Regenerar pistas no cambia pregunta/rúbrica ni campos bloqueados
      if (candidate.phases && Array.isArray(candidate.phases)) {
        const mergedPhases = (currentConfig.phases || []).map((basePhase: any, pi: number) => {
          const genPhase = candidate.phases[pi] || {};
          const mergedItems = (basePhase.items || []).map((baseItem: any, ii: number) => {
            const genItem = (genPhase.items || [])[ii] || {};
            const hints = Array.isArray(genItem.hints) && genItem.hints.length === 3
              ? genItem.hints.map((h: any) => String(h || '').trim()).filter(Boolean)
              : baseItem.hints;
            if (!hints || hints.length !== 3) {
              warnings.push(`Fase ${pi + 1}, Ítem ${ii + 1}: se requieren exactamente 3 niveles de ayuda.`);
            }
            return {
              ...baseItem,
              hints: (hints && hints.length === 3) ? hints : baseItem.hints
            };
          });
          return {
            ...basePhase,
            items: mergedItems
          };
        });
        diff['phases.hints'] = { before: currentConfig.phases, after: mergedPhases };
        candidate.phases = mergedPhases;
      }
      if (currentConfig.title) candidate.title = currentConfig.title;
      if (currentConfig.rubricCriteria) candidate.rubricCriteria = currentConfig.rubricCriteria;
      if (currentConfig.objective) candidate.objective = currentConfig.objective;
    } else if (scope === 'RUBRIC') {
      if (candidate.rubricCriteria && Array.isArray(candidate.rubricCriteria)) {
        const rubSum = candidate.rubricCriteria.reduce((sum: number, r: any) => sum + (Number(r.weight) || 0), 0);
        if (rubSum !== 100) {
          throw Object.assign(new Error(`La rúbrica generada suma ${rubSum} %; debe sumar exactamente 100 %.`), {
            status: 422,
            code: 'INVALID_RUBRIC_WEIGHT_SUM'
          });
        }
        diff['rubricCriteria'] = { before: currentConfig.rubricCriteria, after: candidate.rubricCriteria };
      }
      if (currentConfig.phases) candidate.phases = currentConfig.phases;
      if (currentConfig.title) candidate.title = currentConfig.title;
    } else if (scope === 'PHASES') {
      if (!Array.isArray(candidate.phases) || candidate.phases.length === 0) {
        throw Object.assign(new Error('La propuesta de fases debe contener al menos una fase con actividades.'), {
          status: 422,
          code: 'INVALID_PHASES_STRUCTURE'
        });
      }
      diff['phases'] = { before: currentConfig.phases, after: candidate.phases };
      if (currentConfig.rubricCriteria) candidate.rubricCriteria = currentConfig.rubricCriteria;
    } else {
      if (candidate.rubricCriteria && Array.isArray(candidate.rubricCriteria)) {
        const rubSum = candidate.rubricCriteria.reduce((sum: number, r: any) => sum + (Number(r.weight) || 0), 0);
        if (rubSum !== 100) {
          if (Math.abs(rubSum - 100) <= 3 && candidate.rubricCriteria.length > 0) {
            candidate.rubricCriteria[candidate.rubricCriteria.length - 1].weight += (100 - rubSum);
            warnings.push('Pesos de rúbrica normalizados al 100 % por redondeo.');
          } else {
            throw Object.assign(new Error(`La rúbrica propuesta suma ${rubSum} %; se requiere exactamente 100 %.`), {
              status: 422,
              code: 'INVALID_RUBRIC_WEIGHT_SUM'
            });
          }
        }
      }
      diff['fullConfig'] = { before: currentConfig, after: candidate };
    }

    // Validar que ningún campo bloqueado haya sido alterado
    for (const locked of lockedFields) {
      if (currentConfig[locked] !== undefined) {
        candidate[locked] = currentConfig[locked];
      }
    }

    const diagnostics=diagnoseWorkshopAuthoring(candidate,candidate.title);
    warnings.push(...diagnostics.findings.map(finding=>`${finding.code}: ${finding.message}`));
    return { candidate, diff, warnings:[...new Set(warnings)] };
  }
}
