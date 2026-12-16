export const WORKSHOP_LANGUAGES = ['es', 'en', 'fr', 'pt'] as const;
export type WorkshopLanguage = typeof WORKSHOP_LANGUAGES[number];

export const WORKSHOP_LANGUAGE_NAMES: Record<WorkshopLanguage, string> = {
  es: 'Español',
  en: 'English',
  fr: 'Français',
  pt: 'Português'
};

export function isWorkshopLanguage(value: unknown): value is WorkshopLanguage {
  return typeof value === 'string' && (WORKSHOP_LANGUAGES as readonly string[]).includes(value);
}

export function resolveWorkshopLanguage(value: unknown): WorkshopLanguage {
  return isWorkshopLanguage(value) ? value : 'es';
}

const guidanceLabels: Record<WorkshopLanguage,string> = {
  es:'Orientación previa', en:'Orientation', fr:'Orientation préalable', pt:'Orientação prévia'
};
export function workshopGuidanceLabel(language:unknown):string {
  return guidanceLabels[resolveWorkshopLanguage(language)];
}

// Solo reconoce el encabezado inicial y su primera línea de contenido. Nunca
// convertir texto del caso, después de un párrafo vacío, en orientación.
const guidanceHeadings:Record<WorkshopLanguage,RegExp>={
  es:/^orientacion (?:previa|inicial)$/u,
  en:/^(?:orientation|initial guidance|preliminary guidance)$/u,
  fr:/^(?:orientation(?: prealable)?|consigne prealable)$/u,
  pt:/^orientacao (?:previa|inicial)$/u
};
export function hasWorkshopGuidance(scenario:unknown,language?:unknown):boolean {
  if(typeof scenario!=='string')return false;
  const [first,second='']=scenario.trimStart().split(/\r\n?|\n|\u2028|\u2029/u,2);
  const line=first.normalize('NFD').replace(/\p{M}/gu,'').toLowerCase()
    .replace(/\s+/gu,' ').trim().replace(/^#{1,6} /u,'')
    .replace(/^(\*\*|__|\*|_)(.+?)\1/u,'$2');
  const separator=line.search(/[:.：–—-]/u);
  const label=separator<0?line:line.slice(0,separator).trimEnd();
  // Versiones sin idioma explícito conservan el reconocimiento histórico.
  const accepted=isWorkshopLanguage(language)?[language]:WORKSHOP_LANGUAGES;
  if(!accepted.some(lang=>guidanceHeadings[lang].test(label)))return false;
  const content=(separator<0?'':line.slice(separator+1).trim())||second.trim();
  // El caso o un número aislado tampoco son instrucciones. La revisión
  // pedagógica sigue comprobando idioma, utilidad y ausencia de la solución.
  return /\p{L}{2}/u.test(content)&&!/^(?:caso|case|cas|dados|datos|data|donn[eé]es)\s*[:：]/iu.test(content);
}

export function workshopLanguageInstruction(value: unknown): string {
  const language = resolveWorkshopLanguage(value);
  const instructions: Record<WorkshopLanguage, string> = {
    es: 'Idioma de contenido obligatorio: español. Redacta en español natural y claro todos los campos textuales dirigidos al docente o al estudiante: título, objetivos, instrucciones, fases, escenarios, preguntas, opciones, pistas, ayudas, explicaciones, retroalimentación, rúbrica, criterios, apoyos visuales, encabezados, etiquetas y texto alternativo. Conserva sin traducir citas, nombres propios, identificadores, fórmulas, unidades y datos de fuentes.',
    en: 'Required content language: English. Write all text fields for teachers or students in clear, natural English, including title, objectives, instructions, phases, scenarios, questions, options, hints, support, explanations, feedback, rubric, criteria, visual aids, headings, labels, and alt text. Preserve source quotations, proper names, identifiers, formulas, units, and source data without translation.',
    fr: 'Langue de contenu obligatoire : français. Rédigez en français naturel et clair tous les champs textuels destinés à l’enseignant ou à l’étudiant : titre, objectifs, consignes, phases, scénarios, questions, choix, indices, aides, explications, commentaires, barème, critères, supports visuels, en-têtes, étiquettes et texte alternatif. Conservez sans les traduire les citations, noms propres, identifiants, formules, unités et données des sources.',
    pt: 'Idioma de conteúdo obrigatório: português. Redija em português natural e claro todos os campos textuais destinados ao professor ou ao estudante: título, objetivos, instruções, fases, cenários, perguntas, opções, pistas, ajudas, explicações, feedback, rubrica, critérios, recursos visuais, cabeçalhos, rótulos e texto alternativo. Preserve sem tradução citações, nomes próprios, identificadores, fórmulas, unidades e dados das fontes.'
  };
  return instructions[language];
}

export function workshopLanguageName(value: unknown): string {
  return WORKSHOP_LANGUAGE_NAMES[resolveWorkshopLanguage(value)];
}

export function workshopLanguageLocale(value: unknown): string {
  const language = resolveWorkshopLanguage(value);
  return language === 'pt' ? 'pt-BR' : language === 'en' ? 'en-US' : language === 'fr' ? 'fr-FR' : 'es-CO';
}

export type WorkshopMessageKey =
  | 'greeting'
  | 'learningEncouragement'
  | 'objectiveIntro'
  | 'correctFeedback'
  | 'reviewFeedback'
  | 'partialPrefix'
  | 'attemptThanks'
  | 'nextStep'
  | 'reviewPending'
  | 'questionClosed'
  | 'continueWithNext'
  | 'answerOrHelp'
  | 'reviewContinue'
  | 'reviewWithTeacher'
  | 'partialAttempt'
  | 'assessmentUnavailable'
  | 'assessmentRetry'
  | 'clarificationQuestion'
  | 'hintAcknowledgement'
  | 'hintRetry'
  | 'hintUnavailable'
  | 'hintQualityUnavailable'
  | 'hintRepeated'
  | 'hintRequiredMissing'
  | 'genericCorrect'
  | 'genericIncorrect'
  | 'mathResultPartial'
  | 'scoringApproved'
  | 'scoringPending'
  | 'automaticDecisionNote'
  | 'genericReview'
  | 'objectiveLabel'
  | 'pointsSentence'
  | 'evaluationSentence'
  | 'attemptsSentence'
  | 'helpLimitSentence'
  | 'helpFactorsSentence'
  | 'helpFactorsConstant'
  | 'helpNone'
  | 'newCaseLabel'
  | 'previousCaseLabel'
  | 'visualTitle'
  | 'unableAnswer'
  | 'answerPlaceholder'
  | 'answerRequired'
  | 'unableDeclaration'
  | 'requestGuidance'
  | 'mathNotationClarification'
  | 'mathNotationClarificationReview'
  | 'questionVerified'
  | 'questionExhausted'
  | 'nextHint'
  | 'hintsAttemptsCount'
  | 'reviewAfterProgress'
  | 'studentReviewLog'
  | 'hintLimitReached'
  | 'hintReviewUnavailable'
  | 'evaluationContextUnavailable'
  | 'evaluationTryAgain';

const WORKSHOP_MESSAGES: Record<WorkshopLanguage, Record<WorkshopMessageKey, string>> = {
  es: {
    greeting: '¡Hola! Soy Daniela. Me alegra acompañarte en este taller.',
    learningEncouragement: 'Este taller también es un espacio para aprender: puedes equivocarte, revisar tus ideas y pedir pistas sin temor. Daniela te orientará sin revelar la respuesta.',
    objectiveIntro: 'El propósito es',
    correctFeedback: 'Tu respuesta cumple lo que pide esta pregunta. Gracias por explicar tu idea; podemos continuar.',
    reviewFeedback: 'Necesitamos revisar esta respuesta con el docente antes de confirmar el resultado. Conservamos lo que escribiste y no lo marcamos como incorrecto.',
    partialPrefix: 'Ya lograste:',
    attemptThanks: 'Gracias por compartir tu intento.',
    nextStep: 'Puedes continuar con el siguiente paso.',
    reviewPending: 'La respuesta necesita revisión docente. Puedes continuar con las demás preguntas.',
    questionClosed: 'Cerramos esta pregunta con la evidencia confirmada. El puntaje conserva los componentes logrados y aplica las ayudas solo donde se entregaron.',
    continueWithNext: 'La pregunta queda calificada con el avance confirmado por componente. Puedes seguir con la siguiente; conservamos tus respuestas y la evidencia.',
    answerOrHelp: 'Puedes enviar tu respuesta o solicitar la ayuda disponible.',
    reviewContinue: 'Conservamos tus respuestas y avances. Esta pregunta queda pendiente de revisión docente; puedes continuar con la siguiente.',
    reviewWithTeacher: 'Has trabajado en esta pregunta. Conservamos tus avances y la dejamos pendiente de revisión docente para que puedas continuar; no descontamos ayudas que no recibiste.',
    partialAttempt: 'Gracias por tus intentos. Todavía hay un aspecto por resolver; conservamos tus respuestas para preparar un refuerzo con el docente.',
    assessmentUnavailable: 'No se pudo evaluar tu respuesta en este momento.',
    assessmentRetry: 'Conservamos tu respuesta y no consumiste un intento ni ayudas; puedes volver a intentarlo.',
    clarificationQuestion: '¿A qué parte de la consigna o del material te refieres?',
    hintAcknowledgement: 'Gracias por intentarlo. Vamos por partes.',
    hintRetry: 'La orientación no pudo revisarse. Tus ayudas se conservan.',
    hintUnavailable: 'Esta pregunta aún no tiene una pista revisada. Tu respuesta y tus ayudas se conservan; puedes continuar respondiendo o pedir al docente que revise la pista.',
    hintQualityUnavailable: 'La orientación no superó la revisión pedagógica. Conservamos tus ayudas; puedes completar tu respuesta o reintentar.',
    hintRepeated: 'La orientación recibida repetía la anterior. Conservamos tus ayudas; puedes reintentar o completar tu respuesta.',
    hintRequiredMissing: 'La orientación no pudo revisarse y esta pregunta no tiene una ayuda contextual segura para entregar. Tu respuesta y el ciclo de ayudas se conservan.',
    genericCorrect: 'La respuesta cumple los criterios del ejercicio.',
    genericIncorrect: 'La respuesta todavía no cumple los criterios del ejercicio.',
    mathResultPartial: 'El resultado matemático contiene un error. Se reconoce por separado el planteamiento o la explicación demostrados; revisa el cálculo del resultado.',
    scoringApproved: 'Puntuación determinista autorizada por la política institucional.',
    scoringPending: 'Puntuación determinista de los resultados y ayudas registrados; pendiente de revisión docente.',
    automaticDecisionNote: 'Decisión automática de la política institucional; no representa una revisión docente.',
    genericReview: 'La respuesta requiere revisión docente antes de confirmar el resultado.',
    objectiveLabel: 'El propósito es',
    pointsSentence: 'Este taller suma {points} puntos y la nota se expresa de 0 a {scale}.',
    evaluationSentence: 'La evaluación es {mode} y sigue los criterios y pesos de la rúbrica publicada.',
    attemptsSentence: 'Cada pregunta permite {attempts}.',
    helpLimitSentence: 'Puedes solicitar hasta {count} pistas por pregunta.',
    helpFactorsSentence: 'Los factores de puntaje configurados son: {factors}; la aplicación sigue la rúbrica y la política de cada pregunta.',
    helpFactorsConstant: 'La política vigente mantiene el mismo factor de puntaje en todos los niveles de ayuda ({factor} %).',
    helpNone: 'Este taller no tiene pistas configuradas.',
    newCaseLabel: 'Nuevo caso de transferencia',
    previousCaseLabel: 'Actualización del caso',
    visualTitle: 'Apoyo visual',
    unableAnswer: 'Está bien necesitar más tiempo. Puedes volver a intentarlo o pedir una pista cuando la necesites.',
    answerPlaceholder: 'tu respuesta',
    answerRequired: 'Escribe tu respuesta o indica que no puedes resolverlo.',
    unableDeclaration: 'Declaro que no puedo resolver este ítem.',
    requestGuidance: 'Necesito orientación para continuar con esta pregunta.',
    mathNotationClarification: 'No pude distinguir con seguridad la notación de tu respuesta. Reescríbela con símbolos y paréntesis para que pueda verificarla; conservas tus ayudas y tu oportunidad.',
    mathNotationClarificationReview: 'No pudimos verificar la notación con seguridad. Conservamos tu respuesta y el progreso; el docente revisará esta pregunta sin descontar intentos ni ayudas.',
    questionVerified: 'La respuesta ha sido verificada.',
    questionExhausted: 'Se cerró esta pregunta tras completar los ciclos de ayuda disponibles. Conservamos la evidencia para orientar el refuerzo.',
    nextHint: 'La respuesta todavía no cumple los criterios. Solicita la siguiente ayuda para continuar.',
    hintsAttemptsCount: 'Ya utilizaste {hints} pistas y llevas {attempts} de {maxAttempts} intentos. Puedes completar la respuesta sin otra pista o continuar y dejarla para revisión docente.',
    reviewAfterProgress: 'Has trabajado en esta pregunta. Conservamos tus avances y la dejamos pendiente de revisión docente para que puedas continuar; no descontamos ayudas que no recibiste.',
    studentReviewLog: 'Continuó y dejó la pregunta para revisión docente.',
    hintLimitReached: 'Ya recibiste las ayudas disponibles. Puedes corregir o ampliar tu respuesta.',
    hintReviewUnavailable: 'La orientación no pudo revisarse. Tus ayudas se conservan.',
    evaluationContextUnavailable: 'No se pudo consultar el contexto de evaluación. Puedes volver a intentarlo.',
    evaluationTryAgain: 'La evaluación no está disponible. Tu oportunidad no cambió; puedes volver a intentarlo.'
  },
  en: {
    greeting: 'Hello! I’m Daniela. I’m glad to work through this workshop with you.',
    learningEncouragement: 'This workshop is also a place to learn. You can make mistakes, revisit your ideas, and ask for hints. Daniela will guide you without revealing the answer.',
    objectiveIntro: 'The purpose is',
    correctFeedback: 'Your answer meets what this question asks. Thank you for explaining your idea. Let’s continue.',
    reviewFeedback: 'The teacher needs to review this answer before we can confirm the result. Your response is saved and has not been marked incorrect.',
    partialPrefix: 'You have completed:',
    attemptThanks: 'Thank you for sharing your attempt.',
    nextStep: 'You can continue to the next step.',
    reviewPending: 'This answer needs the teacher’s review. You can continue with the other questions.',
    questionClosed: 'We closed this question using the confirmed evidence. The score keeps the components you achieved and applies help adjustments only where help was given.',
    continueWithNext: 'This question is scored using the component progress we confirmed. You can continue to the next one; we have kept your answers and evidence.',
    answerOrHelp: 'You can submit your answer or ask for the available help.',
    reviewContinue: 'We have kept your answers and progress. This question is waiting for the teacher’s review; you can continue to the next one.',
    reviewWithTeacher: 'You have worked through this question. We have kept your progress and left it for the teacher to review so you can continue; help you did not receive was not deducted.',
    partialAttempt: 'Thank you for your attempts. One part still needs work; we have kept your answers so the teacher can prepare follow-up practice.',
    assessmentUnavailable: 'Your answer could not be assessed right now.',
    assessmentRetry: 'Your answer is saved, and no attempt or help was used. You can try again.',
    clarificationQuestion: 'Which part of the prompt or material are you referring to?',
    hintAcknowledgement: 'Thank you for trying. Let’s work through it step by step.',
    hintRetry: 'The guidance could not be reviewed. Your help remains available.',
    hintUnavailable: 'This question does not yet have a reviewed hint. Your answer and help are saved; you can keep answering or ask the teacher to review the hint.',
    hintQualityUnavailable: 'The guidance did not pass the pedagogical review. Your help is preserved; you can finish your answer or try again.',
    hintRepeated: 'The guidance repeated an earlier hint. Your help is preserved; you can try again or finish your answer.',
    hintRequiredMissing: 'The guidance could not be reviewed, and this question has no safe contextual hint to deliver. Your answer and help cycle are preserved.',
    genericCorrect: 'Your answer meets the exercise criteria.',
    genericIncorrect: 'Your answer does not yet meet the exercise criteria.',
    mathResultPartial: 'Your approach or explanation earned credit. Check the calculation that led to your final result.',
    scoringApproved: 'The institutional policy authorized the calculated score.',
    scoringPending: 'The score reflects recorded results and help used. Teacher review is pending.',
    automaticDecisionNote: 'The institutional policy authorized this decision automatically. A teacher has not reviewed it.',
    genericReview: 'The answer needs teacher review before its result can be confirmed.',
    objectiveLabel: 'The purpose is',
    pointsSentence: 'This workshop is worth {points} points and uses a score scale from 0 to {scale}.',
    evaluationSentence: 'Assessment is {mode} and follows the criteria and weights in the published rubric.',
    attemptsSentence: 'Each question allows {attempts}.',
    helpLimitSentence: 'You can request up to {count} hints per question.',
    helpFactorsSentence: 'The configured score factors are: {factors}; the app follows each question’s rubric and policy.',
    helpFactorsConstant: 'The current policy keeps the same score factor for every hint level ({factor}%).',
    helpNone: 'This workshop has no hints configured.',
    newCaseLabel: 'New transfer case',
    previousCaseLabel: 'Case update',
    visualTitle: 'Visual support',
    unableAnswer: 'It is okay to need more time. You can try again or ask for a hint when you need one.',
    answerPlaceholder: 'your answer',
    answerRequired: 'Enter an answer or indicate that you cannot solve this question.',
    unableDeclaration: 'I cannot solve this question.',
    requestGuidance: 'I need some guidance to continue with this question.',
    mathNotationClarification: 'I could not read the notation in your answer with confidence. Rewrite it using symbols and parentheses so I can check it; your hints and attempt are preserved.',
    mathNotationClarificationReview: 'We could not verify the notation with confidence. Your answer and progress are saved; the teacher will review this question without deducting attempts or hints.',
    questionVerified: 'Your answer has been checked.',
    questionExhausted: 'This question was closed after the available help cycles. We kept the evidence to guide follow-up practice.',
    nextHint: 'Your answer does not yet meet the criteria. Ask for the next hint to continue.',
    hintsAttemptsCount: 'You have used {hints} hints and made {attempts} of {maxAttempts} attempts. You can finish without another hint or continue and leave it for the teacher to review.',
    reviewAfterProgress: 'You have worked through this question. We have kept your progress and left it for the teacher to review so you can continue; help you did not receive was not deducted.',
    studentReviewLog: 'Continued and left the question for the teacher to review.',
    hintLimitReached: 'You have received all available hints. You can revise or expand your answer.',
    hintReviewUnavailable: 'The guidance could not be reviewed. Your help remains available.',
    evaluationContextUnavailable: 'The evaluation context could not be retrieved. You can try again.',
    evaluationTryAgain: 'Assessment is unavailable. Your attempt was not changed; you can try again.'
  },
  fr: {
    greeting: 'Bonjour ! Je suis Daniela. Je suis ravie de vous accompagner dans cet atelier.',
    learningEncouragement: 'Cet atelier est aussi un espace d’apprentissage. Vous pouvez vous tromper, revoir vos idées et demander des indices. Daniela vous guidera sans révéler la réponse.',
    objectiveIntro: 'L’objectif est de',
    correctFeedback: 'Votre réponse répond à la consigne de cette question. Merci d’avoir expliqué votre idée. Continuons.',
    reviewFeedback: 'L’enseignant doit examiner cette réponse avant que nous puissions confirmer le résultat. Votre réponse est conservée et n’a pas été marquée comme incorrecte.',
    partialPrefix: 'Vous avez déjà réussi :',
    attemptThanks: 'Merci d’avoir partagé votre tentative.',
    nextStep: 'Vous pouvez passer à l’étape suivante.',
    reviewPending: 'La réponse doit être examinée par l’enseignant. Vous pouvez continuer avec les autres questions.',
    questionClosed: 'Nous avons clos cette question à partir des preuves confirmées. Le score conserve les composantes réussies et applique les aides uniquement lorsqu’elles ont été fournies.',
    continueWithNext: 'Cette question est évaluée selon les progrès confirmés pour chaque composante. Vous pouvez passer à la suivante ; vos réponses et les preuves sont conservées.',
    answerOrHelp: 'Vous pouvez envoyer votre réponse ou demander l’aide disponible.',
    reviewContinue: 'Vos réponses et vos progrès sont conservés. Cette question attend la révision de l’enseignant ; vous pouvez passer à la suivante.',
    reviewWithTeacher: 'Vous avez travaillé sur cette question. Vos progrès sont conservés et la question est en attente de révision par l’enseignant ; les aides non reçues ne sont pas déduites.',
    partialAttempt: 'Merci pour vos tentatives. Un élément reste à résoudre ; vos réponses sont conservées pour préparer un exercice de renforcement avec l’enseignant.',
    assessmentUnavailable: 'Votre réponse n’a pas pu être évaluée pour le moment.',
    assessmentRetry: 'Votre réponse est conservée ; aucune tentative ni aide n’a été consommée. Vous pouvez réessayer.',
    clarificationQuestion: 'À quelle partie de la consigne ou du document faites-vous référence ?',
    hintAcknowledgement: 'Merci d’avoir essayé. Avançons étape par étape.',
    hintRetry: 'L’accompagnement n’a pas pu être vérifié. Vos aides sont conservées.',
    hintUnavailable: 'Cette question ne dispose pas encore d’un indice révisé. Votre réponse et vos aides sont conservées ; continuez à répondre ou demandez à l’enseignant de réviser l’indice.',
    hintQualityUnavailable: 'L’accompagnement n’a pas passé la révision pédagogique. Vos aides sont conservées ; vous pouvez compléter votre réponse ou réessayer.',
    hintRepeated: 'L’accompagnement répétait un indice précédent. Vos aides sont conservées ; vous pouvez réessayer ou compléter votre réponse.',
    hintRequiredMissing: 'L’accompagnement n’a pas pu être vérifié et cette question ne dispose pas d’un indice contextuel sûr. Votre réponse et le cycle d’aides sont conservés.',
    genericCorrect: 'Votre réponse répond aux critères de l’exercice.',
    genericIncorrect: 'Votre réponse ne répond pas encore aux critères de l’exercice.',
    mathResultPartial: 'Votre démarche ou votre explication a été prise en compte. Vérifiez le calcul qui a conduit au résultat final.',
    scoringApproved: 'La politique de l’établissement autorise la note calculée.',
    scoringPending: 'La note tient compte des résultats et des aides utilisées. La validation par l’enseignant est en attente.',
    automaticDecisionNote: 'Décision automatique selon la politique de l’établissement, sans intervention de l’enseignant.',
    genericReview: 'La réponse doit être examinée par l’enseignant avant de confirmer le résultat.',
    objectiveLabel: 'L’objectif est de',
    pointsSentence: 'Cet atelier vaut {points} points et utilise une échelle de 0 à {scale}.',
    evaluationSentence: 'L’évaluation est {mode} et suit les critères et les pondérations du barème publié.',
    attemptsSentence: 'Chaque question permet {attempts}.',
    helpLimitSentence: 'Vous pouvez demander jusqu’à {count} indices par question.',
    helpFactorsSentence: 'Les facteurs de score configurés sont : {factors} ; l’application suit le barème et la politique de chaque question.',
    helpFactorsConstant: 'La politique actuelle conserve le même facteur de score à tous les niveaux d’aide ({factor} %).',
    helpNone: 'Aucun indice n’est configuré pour cet atelier.',
    newCaseLabel: 'Nouveau cas de transfert',
    previousCaseLabel: 'Mise à jour du cas',
    visualTitle: 'Support visuel',
    unableAnswer: 'Vous avez le droit d’avoir besoin de plus de temps. Vous pouvez réessayer ou demander un indice lorsque vous en avez besoin.',
    answerPlaceholder: 'votre réponse',
    answerRequired: 'Saisissez une réponse ou indiquez que vous ne pouvez pas résoudre cette question.',
    unableDeclaration: 'Je ne parviens pas à résoudre cette question.',
    requestGuidance: 'J’ai besoin d’aide pour poursuivre cette question.',
    mathNotationClarification: 'Je n’ai pas pu lire la notation de votre réponse avec certitude. Réécrivez-la avec des symboles et des parenthèses afin que je puisse la vérifier ; vos indices et votre tentative sont conservés.',
    mathNotationClarificationReview: 'Nous n’avons pas pu vérifier la notation avec certitude. Votre réponse et vos progrès sont conservés ; l’enseignant révisera cette question sans déduire de tentative ni d’indice.',
    questionVerified: 'Votre réponse a été vérifiée.',
    questionExhausted: 'Cette question a été close après les cycles d’aide disponibles. Les preuves sont conservées pour orienter le renforcement.',
    nextHint: 'Votre réponse ne répond pas encore aux critères. Demandez l’indice suivant pour continuer.',
    hintsAttemptsCount: 'Vous avez utilisé {hints} indices sur {maxHints} et effectué {attempts} tentatives sur {maxAttempts}. Vous pouvez compléter votre réponse sans nouvel indice ou continuer en laissant la question à réviser par l’enseignant.',
    reviewAfterProgress: 'Vous avez travaillé sur cette question. Vos progrès sont conservés et la question est en attente de révision par l’enseignant ; les aides non reçues ne sont pas déduites.',
    studentReviewLog: 'A continué et laissé la question à réviser par l’enseignant.',
    hintLimitReached: 'Vous avez reçu tous les indices disponibles. Vous pouvez corriger ou développer votre réponse.',
    hintReviewUnavailable: 'L’accompagnement n’a pas pu être révisé. Vos aides sont conservées.',
    evaluationContextUnavailable: 'Le contexte d’évaluation n’a pas pu être consulté. Vous pouvez réessayer.',
    evaluationTryAgain: 'L’évaluation est indisponible. Votre tentative n’a pas changé ; vous pouvez réessayer.'
  },
  pt: {
    greeting: 'Olá! Sou Daniela. Fico feliz em acompanhar você neste workshop.',
    learningEncouragement: 'Este workshop também é um espaço de aprendizagem. Você pode errar, rever suas ideias e pedir dicas. Daniela vai orientar você sem revelar a resposta.',
    objectiveIntro: 'O objetivo é',
    correctFeedback: 'Sua resposta atende ao que esta questão pede. Obrigada por explicar sua ideia. Vamos continuar.',
    reviewFeedback: 'O professor precisa revisar esta resposta antes de confirmarmos o resultado. Sua resposta foi salva e não foi marcada como incorreta.',
    partialPrefix: 'Você já conseguiu:',
    attemptThanks: 'Obrigada por compartilhar sua tentativa.',
    nextStep: 'Você pode continuar para a próxima etapa.',
    reviewPending: 'A resposta precisa ser revisada pelo professor. Você pode continuar com as outras questões.',
    questionClosed: 'Encerramos esta questão com as evidências confirmadas. A pontuação mantém os componentes alcançados e aplica os descontos por ajuda somente onde ela foi oferecida.',
    continueWithNext: 'Esta questão foi avaliada pelo progresso confirmado em cada componente. Você pode seguir para a próxima; suas respostas e evidências foram preservadas.',
    answerOrHelp: 'Você pode enviar sua resposta ou pedir a ajuda disponível.',
    reviewContinue: 'Suas respostas e seu progresso foram preservados. Esta questão aguarda a revisão do professor; você pode seguir para a próxima.',
    reviewWithTeacher: 'Você trabalhou nesta questão. Seu progresso foi preservado e ela ficou aguardando a revisão do professor para que você possa continuar; nenhuma ajuda não recebida foi descontada.',
    partialAttempt: 'Obrigado pelas tentativas. Ainda há um ponto a resolver; suas respostas foram preservadas para preparar um reforço com o professor.',
    assessmentUnavailable: 'Não foi possível avaliar sua resposta neste momento.',
    assessmentRetry: 'Sua resposta foi preservada, e nenhuma tentativa ou ajuda foi consumida. Você pode tentar novamente.',
    clarificationQuestion: 'A qual parte da instrução ou do material você está se referindo?',
    hintAcknowledgement: 'Obrigado por tentar. Vamos por partes.',
    hintRetry: 'Não foi possível revisar a orientação. Suas ajudas foram preservadas.',
    hintUnavailable: 'Esta questão ainda não tem uma dica revisada. Sua resposta e suas ajudas foram preservadas; continue respondendo ou peça ao professor que revise a dica.',
    hintQualityUnavailable: 'A orientação não passou pela revisão pedagógica. Suas ajudas foram preservadas; você pode completar sua resposta ou tentar novamente.',
    hintRepeated: 'A orientação repetiu uma dica anterior. Suas ajudas foram preservadas; tente novamente ou complete sua resposta.',
    hintRequiredMissing: 'Não foi possível revisar a orientação, e esta questão não tem uma dica contextual segura para entregar. Sua resposta e o ciclo de ajudas foram preservados.',
    genericCorrect: 'Sua resposta atende aos critérios do exercício.',
    genericIncorrect: 'Sua resposta ainda não atende aos critérios do exercício.',
    mathResultPartial: 'Seu raciocínio ou sua explicação recebeu crédito. Confira o cálculo que levou ao resultado final.',
    scoringApproved: 'A política da instituição autorizou a nota calculada.',
    scoringPending: 'A nota considera os resultados e as ajudas utilizadas. A revisão do professor está pendente.',
    automaticDecisionNote: 'Decisão automática conforme a política da instituição, sem revisão do professor.',
    genericReview: 'A resposta precisa ser revisada pelo professor antes de confirmar o resultado.',
    objectiveLabel: 'O objetivo é',
    pointsSentence: 'Este workshop vale {points} pontos e usa uma escala de 0 a {scale}.',
    evaluationSentence: 'A avaliação é {mode} e segue os critérios e pesos da rubrica publicada.',
    attemptsSentence: 'Cada questão permite {attempts}.',
    helpLimitSentence: 'Você pode pedir até {count} dicas por questão.',
    helpFactorsSentence: 'Os fatores de pontuação configurados são: {factors}; o aplicativo segue a rubrica e a política de cada questão.',
    helpFactorsConstant: 'A política atual mantém o mesmo fator de pontuação em todos os níveis de ajuda ({factor}%).',
    helpNone: 'Este workshop não tem dicas configuradas.',
    newCaseLabel: 'Novo caso de transferência',
    previousCaseLabel: 'Atualização do caso',
    visualTitle: 'Apoio visual',
    unableAnswer: 'Tudo bem precisar de mais tempo. Você pode tentar novamente ou pedir uma dica quando precisar.',
    answerPlaceholder: 'sua resposta',
    answerRequired: 'Escreva sua resposta ou indique que não consegue resolver esta questão.',
    unableDeclaration: 'Não consigo resolver esta questão.',
    requestGuidance: 'Preciso de orientação para prosseguir com esta questão.',
    mathNotationClarification: 'Não consegui interpretar a notação da sua resposta com segurança. Reescreva usando símbolos e parênteses para que eu possa verificar; suas ajudas e sua tentativa foram preservadas.',
    mathNotationClarificationReview: 'Não conseguimos verificar a notação com segurança. Sua resposta e seu progresso foram preservados; o professor revisará esta questão sem descontar tentativas nem ajudas.',
    questionVerified: 'Sua resposta foi verificada.',
    questionExhausted: 'Esta questão foi encerrada após os ciclos de ajuda disponíveis. As evidências foram preservadas para orientar o reforço.',
    nextHint: 'Sua resposta ainda não atende aos critérios. Peça a próxima ajuda para continuar.',
    hintsAttemptsCount: 'Você já usou {hints} dicas e fez {attempts} de {maxAttempts} tentativas. Você pode completar a resposta sem outra dica ou continuar e deixá-la para revisão do professor.',
    reviewAfterProgress: 'Você trabalhou nesta questão. Seu progresso foi preservado e ela ficou aguardando a revisão do professor para que você possa continuar; nenhuma ajuda não recebida foi descontada.',
    studentReviewLog: 'Continuou e deixou a questão para revisão do professor.',
    hintLimitReached: 'Você já recebeu todas as ajudas disponíveis. Pode corrigir ou ampliar sua resposta.',
    hintReviewUnavailable: 'Não foi possível revisar a orientação. Suas ajudas foram preservadas.',
    evaluationContextUnavailable: 'Não foi possível consultar o contexto da avaliação. Você pode tentar novamente.',
    evaluationTryAgain: 'A avaliação está indisponível. Sua tentativa não foi alterada; você pode tentar novamente.'
  }
};

export function workshopMessage(value: unknown, key: WorkshopMessageKey): string {
  return WORKSHOP_MESSAGES[resolveWorkshopLanguage(value)][key];
}
