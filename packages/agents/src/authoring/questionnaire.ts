import { resolveItemSupportPlan } from '@plataforma/contracts';

export type AuthoringAnswerKind = 'text' | 'competencies' | 'number' | 'evalMode' | 'hintGenerationMode' | 'visual' | 'rubric' | 'sources' | 'example';
export type AuthoringCompletion = 'text' | 'title' | 'competencies' | 'number' | 'hintsPolicy' | 'evalMode' | 'hintGenerationMode' | 'rubric' | 'sources' | 'example';

/** Single question catalogue consumed by both the API and the teacher UI. */
export interface AuthoringQuestion {
  id: string;
  /** Kept for clients of the previous questions endpoint. */
  key: string;
  label: string;
  questionText: string;
  example: string;
  kind: AuthoringAnswerKind;
  field: string;
  completion: AuthoringCompletion;
  minimum?: number;
  maximum?: number;
  validOptions?: string[];
  purpose: string;
  effect: string;
  expectedFormat: string;
  contextKeys: string[];
  basicHelp: string;
}

const q = (input: AuthoringQuestion): AuthoringQuestion => input;

export const AUTHORING_QUESTIONS: AuthoringQuestion[] = [
  q({id:'title',key:'title',label:'Título',questionText:'¿Cómo se llamará el taller?',example:'Innovación digital: diseño y validación de prototipos',kind:'text',field:'title',completion:'title',purpose:'Identifica el taller en las listas y comunicaciones.',effect:'Se guarda como título del borrador; no define su contenido pedagógico.',expectedFormat:'Un nombre breve y específico.',contextKeys:['subjectName','gradeLevel'],basicHelp:'Elige un nombre que permita reconocer el tema y el producto de aprendizaje.'}),
  q({id:'objective',key:'objective',label:'Objetivo',questionText:'¿Qué debe aprender el estudiante al terminar el taller?',example:'Diseñar y justificar un prototipo digital para atender una necesidad identificada',kind:'text',field:'objective',completion:'text',purpose:'Delimita el aprendizaje que orienta las actividades y la revisión.',effect:'Sirve de referencia para preguntas, criterios y retroalimentación.',expectedFormat:'Una frase con una acción observable y su contexto.',contextKeys:['subjectName','gradeLevel','concepts','learningObjectives'],basicHelp:'Describe lo que el estudiante podrá hacer al finalizar; puedes usar un verbo observable como analizar, diseñar o justificar.'}),
  q({id:'compIds',key:'competencyIds',label:'Competencias',questionText:'¿Qué competencias del catálogo curricular se trabajarán? Elige las del catálogo o escribe una propuesta.',example:'Diseñar soluciones digitales y justificar decisiones con evidencia',kind:'competencies',field:'competencyIds',completion:'competencies',purpose:'Vincula el taller con desempeños curriculares de la asignatura.',effect:'Las competencias seleccionadas se usan en el diseño y seguimiento del taller.',expectedFormat:'Selecciona una o más competencias autorizadas; una propuesta escrita requiere revisión y vinculación al catálogo.',contextKeys:['subjectId','competencies'],basicHelp:'Elige competencias relacionadas con el objetivo. Una propuesta escrita no crea ni autoriza una competencia automáticamente.'}),
  q({id:'prereq',key:'prerequisites',label:'Conocimientos previos',questionText:'¿Qué conocimientos previos se requieren?',example:'Identificar una necesidad y describir a quién afecta',kind:'text',field:'prerequisites',completion:'text',purpose:'Aclara qué se espera que el estudiante ya conozca.',effect:'Ayuda a ajustar el punto de partida y evita asumir conocimientos no indicados.',expectedFormat:'Conceptos o habilidades previas, o escribe “ninguno”.',contextKeys:['subjectName','gradeLevel','concepts'],basicHelp:'Indica los conocimientos necesarios antes de iniciar. Si no se requieren, responde “ninguno”.'}),
  q({id:'outOfScope',key:'outOfScope',label:'Fuera del taller',questionText:'¿Qué queda fuera del taller?',example:'Implementar una aplicación completa o publicar datos personales',kind:'text',field:'outOfScope',completion:'text',purpose:'Marca los límites del contenido y de las tareas.',effect:'Orienta al tutor para no desviar la actividad hacia temas excluidos.',expectedFormat:'Temas o acciones que no deben abordarse.',contextKeys:['objective','concepts','subjectName'],basicHelp:'Señala qué no debe cubrir este taller. Puedes responder “ninguno” si no hay límites particulares.'}),
  q({id:'interaction',key:'interactionPolicy',label:'Interacción del tutor',questionText:'¿Cómo debe interactuar el tutor con el estudiante?',example:'Hace preguntas guiadas y pide justificar las decisiones antes de sugerir alternativas',kind:'text',field:'interactionPolicy',completion:'text',purpose:'Define el estilo de acompañamiento durante las actividades.',effect:'Alimenta las instrucciones del TutorAgent; una regla textual no crea capacidades nuevas.',expectedFormat:'Describe cómo pregunta, orienta y responde ante una dificultad.',contextKeys:['objective','concepts','existingTutorRules'],basicHelp:'Piensa cuándo el tutor pregunta, cuándo ofrece una pista y cuánto explica. El tutor existente aplica solo los controles que ya soporta.'}),
  q({id:'explainWhen',key:'explainWhen',label:'Cuándo explicar',questionText:'¿Cuándo debe explicar un procedimiento?',example:'Después de dos intentos fallidos, primero pregunta qué parte genera dificultad',kind:'text',field:'explainWhen',completion:'text',purpose:'Aclara en qué momento una explicación es adecuada.',effect:'Configura una orientación para la interacción del tutor.',expectedFormat:'Una condición observable, como intentos o una dificultad concreta.',contextKeys:['interactionPolicy','objective'],basicHelp:'Indica una señal que permita reconocer cuándo conviene explicar. No crea por sí sola un contador o regla que el runtime no tenga.'}),
  q({id:'hintsPolicy',key:'hintsPolicy',label:'Cuándo dar pistas',questionText:'¿Cuándo y cómo debe dar pistas? Indica el máximo de pistas.',example:'Pistas graduales, máximo 3 por ejercicio, sin revelar la respuesta completa',kind:'number',field:'hintsPolicy',completion:'hintsPolicy',minimum:0,maximum:10,purpose:'Define el tipo y el límite de las pistas.',effect:'El texto orienta al tutor y el máximo numérico limita las pistas disponibles.',expectedFormat:'Describe la progresión e incluye explícitamente un máximo entero de 0 a 10.',contextKeys:['objective','interactionPolicy','existingTutorRules'],basicHelp:'Una pista debe orientar sin entregar la solución. Incluye un número explícito; por ejemplo, “máximo 3 pistas graduales”.'}),
  q({id:'hintGenerationMode',key:'hintGenerationMode',label:'Modo de pistas',questionText:'¿Cómo se prepararán las pistas?',example:'Híbrido: usar las pistas del docente y adaptarlas al contexto',kind:'hintGenerationMode',field:'hintGenerationMode',completion:'hintGenerationMode',validOptions:['TEACHER','DANIELA_AI','HYBRID'],purpose:'Selecciona el origen de las pistas.',effect:'El modo elegido determina si se usan pistas docentes, generadas por IA o un enfoque híbrido.',expectedFormat:'Elige Docente, Daniela IA o Híbrido.',contextKeys:['existingTutorRules','knowledgeMode'],basicHelp:'Docente usa pistas preparadas; Daniela IA genera pistas contextuales; Híbrido combina ambas opciones.'}),
  q({id:'effortTolerancePercent',key:'effortTolerancePercent',label:'Tolerancia al esfuerzo',questionText:'¿Qué porcentaje de tolerancia al esfuerzo deseas premiar?',example:'50 %',kind:'number',field:'effortTolerancePercent',completion:'number',minimum:0,maximum:100,purpose:'Define el porcentaje asociado al esfuerzo según la configuración disponible.',effect:'Se guarda como valor numérico entre 0 y 100.',expectedFormat:'Un número entero seguido opcionalmente por %, entre 0 y 100.',contextKeys:['existingTutorRules','assessmentPolicy'],basicHelp:'Indica un porcentaje explícito. No se asumirá 50 % si el campo queda vacío o la respuesta no contiene un valor válido.'}),
  q({id:'feedback',key:'feedbackPolicy',label:'Retroalimentación',questionText:'¿Cómo debe retroalimentar?',example:'Reconoce lo correcto, señala el error sin resolverlo y propone un siguiente intento',kind:'text',field:'feedbackPolicy',completion:'text',purpose:'Define cómo se comunica el progreso o un error.',effect:'Orienta la retroalimentación del tutor y la revisión del desempeño.',expectedFormat:'Describe qué reconocer y cómo orientar el siguiente paso.',contextKeys:['objective','interactionPolicy'],basicHelp:'Aclara cómo mantener una retroalimentación útil y respetuosa sin revelar directamente la solución.'}),
  q({id:'adapt',key:'adaptationPolicy',label:'Adaptación',questionText:'¿Cómo debe adaptar la dificultad?',example:'Si resuelve con autonomía, comparar dos alternativas; si necesita apoyo, trabajar un caso guiado',kind:'text',field:'adaptationPolicy',completion:'text',purpose:'Describe cómo variar el desafío o el apoyo.',effect:'Orienta al tutor; no configura automáticamente nuevas ramas que el taller no contenga.',expectedFormat:'Relaciona una señal del estudiante con un ajuste de dificultad o apoyo.',contextKeys:['objective','phases','existingTutorRules'],basicHelp:'Explica qué respuesta del estudiante cambia el nivel de apoyo. Evita prometer fases automáticas que no estén configuradas.'}),
  q({id:'evidences',key:'evidencesToCollect',label:'Evidencias',questionText:'¿Qué evidencias debe considerar el evaluador?',example:'Explicación del problema, decisiones del prototipo y resultados de la validación',kind:'text',field:'evidencesToCollect',completion:'text',purpose:'Precisa qué producciones permiten valorar el objetivo.',effect:'Orienta la revisión; solo se pueden registrar evidencias que el producto realmente captura.',expectedFormat:'Enumera respuestas, decisiones o productos observables.',contextKeys:['objective','phases','availableEvidence'],basicHelp:'Distingue la evidencia que deseas observar de la que la plataforma captura hoy. Escribir “archivo” no habilita una carga de archivos.'}),
  q({id:'recheck',key:'recheckExercise',label:'Nueva comprobación',questionText:'¿Cómo se comprobará nuevamente el aprendizaje?',example:'Analizar un caso distinto y justificar una propuesta sin pistas',kind:'text',field:'recheckExercise',completion:'text',purpose:'Propone comprobar transferencia o retención después de la práctica.',effect:'Debe corresponder a una actividad o ítem que el taller configure.',expectedFormat:'Describe una tarea nueva y qué aprendizaje comprobará.',contextKeys:['objective','phases','availableRecheckItems'],basicHelp:'Propón un caso diferente al de práctica. Esta descripción no crea por sí sola una nueva actividad.'}),
  q({id:'achievement',key:'achievementCriterion',label:'Criterio de logro',questionText:'¿Cuándo se considera logrado?',example:'Delimita la necesidad, justifica una solución y explica qué mostró su validación',kind:'text',field:'achievementCriterion',completion:'text',purpose:'Hace explícito qué desempeño indica el logro del objetivo.',effect:'Orienta criterios y revisión; el umbral numérico debe coincidir con la política de evaluación vigente.',expectedFormat:'Uno o más comportamientos observables y, si aplica, su umbral.',contextKeys:['objective','rubricCriteria','assessmentPolicy'],basicHelp:'Conecta el logro con el objetivo y evidencia observable. No propongas un umbral oficial sin una política que lo respalde.'}),
  q({id:'evalMode',key:'evalMode',label:'Modo de evaluación',questionText:'¿Qué modo de evaluación aplicará el EvaluatorAgent?',example:'Híbrida',kind:'evalMode',field:'evalMode',completion:'evalMode',validOptions:['Híbrida','Automática','Manual'],purpose:'Elige quién o qué participa en la revisión.',effect:'Configura el modo de evaluación soportado por el taller.',expectedFormat:'Selecciona Híbrida, Automática o Manual.',contextKeys:['assessmentPolicy','tenantEvaluationSettings'],basicHelp:'Híbrida combina evaluación automatizada con revisión humana según la política; Automática y Manual cambian quién realiza la valoración.'}),
  q({id:'rubricSpec',key:'rubricCriteria',label:'Rúbrica y criterios',questionText:'¿Qué criterios y pesos tendrá la rúbrica de evaluación (escala 0.0 a 5.0)?',example:'Definición del problema 30 %, prototipo 35 %, validación 35 %',kind:'rubric',field:'rubricCriteria',completion:'rubric',purpose:'Explicita qué dimensiones se valoran y su peso relativo.',effect:'La rúbrica estructurada del editor alimenta la evaluación; un texto libre no se convierte automáticamente en criterios aplicables.',expectedFormat:'Criterios con descriptores y pesos que sumen 100 %; revisar la escala configurada en el editor.',contextKeys:['objective','availableEvidence','assessmentPolicy'],basicHelp:'Distribuye 100 % entre criterios observables. La propuesta requiere revisión y el editor estructurado es la fuente que aplica la rúbrica.'}),
  q({id:'sources',key:'knowledgeSourceIds',label:'Fuentes',questionText:'¿Qué fuentes autorizadas puede utilizar el tutor?',example:'Selecciona el programa o material docente vinculado a esta asignatura',kind:'sources',field:'knowledgeSourceIds',completion:'sources',purpose:'Limita el material de referencia disponible para el tutor.',effect:'Solo fuentes vinculadas y autorizadas por ID pueden alimentar recuperación documental.',expectedFormat:'Selecciona fuentes disponibles desde el catálogo; un nombre escrito no las autoriza.',contextKeys:['subjectId','authorizedSources','knowledgeMode'],basicHelp:'Revisa el selector de fuentes de la asignatura. Si un documento no aparece allí, nombrarlo en una respuesta no da acceso al tutor.'}),
  q({id:'visualStyle',key:'visualStyle',label:'Apoyos visuales',questionText:'¿Qué tipo de ejemplos visuales quieres incluir en las preguntas?',example:'Una matriz comparativa que el estudiante pueda analizar',kind:'visual',field:'visualStyle',completion:'text',purpose:'Indica si el taller usará apoyos visuales y de qué tipo.',effect:'Orienta la preparación de preguntas; no garantiza un archivo o recurso externo.',expectedFormat:'Una gráfica de función, tabla, gráfico, matriz, diagrama o “ninguno”.',contextKeys:['objective','phases','visualCapabilities'],basicHelp:'Elige el apoyo que ayuda a razonar sobre el objetivo. “Ninguno” es una respuesta válida.'}),
  q({id:'weight',key:'weight',label:'Peso en la materia',questionText:'¿Qué peso tendrá dentro de la materia? (0 si es formativo)',example:'30',kind:'number',field:'publication.weight',completion:'number',minimum:0,maximum:100,purpose:'Define el aporte porcentual del taller a la materia.',effect:'El peso se guarda en la publicación; 0 identifica un taller formativo.',expectedFormat:'Número entero de 0 a 100.',contextKeys:['sectionId','existingGradeWeights'],basicHelp:'Usa 0 para una actividad formativa. Para una actividad calificable, el total de la sección no debe exceder 100 %.'}),
  q({id:'example',key:'example',label:'Ejercicio ejemplo',questionText:'Escribe un ejercicio de ejemplo y su respuesta esperada para revisar la propuesta.',example:'¿Qué necesidad aborda el prototipo? | Busca reducir el tiempo que una persona dedica a una tarea',kind:'example',field:'exampleQ/exampleA',completion:'example',purpose:'Da un caso de muestra para revisar el diseño y el comportamiento esperado.',effect:'Se usa como referencia del taller; no reemplaza las preguntas de sus fases.',expectedFormat:'Pregunta | respuesta esperada.',contextKeys:['objective','concepts','gradeLevel'],basicHelp:'Escribe un caso relacionado con el objetivo y una respuesta de referencia que el docente pueda revisar.'})
];

export function isAuthoringQuestionComplete(question: AuthoringQuestion, draft: Record<string, any>): boolean {
  const value = question.id === 'title' ? (draft.title ?? draft[question.field])
    : question.id === 'weight' ? (draft.publication?.weight ?? draft.weight)
    : question.id === 'example' ? null
    : question.id === 'compIds' ? (draft.competencyIds ?? draft.compIds)
    : draft[question.field];
  switch (question.completion) {
    case 'title': return typeof value==='string'&&value.trim().length>0;
    case 'competencies': return Array.isArray(value) && value.length > 0 && value.every((id:unknown) => typeof id === 'string' && id.trim().length > 0);
    case 'sources': {
      const mode=draft.knowledgeMode||(draft.knowledgeSourceIds?.length?'HYBRID':'AI_ONLY');
      const depends=(draft.phases||[]).some((phase:any)=>(phase.items||[]).some((item:any)=>item?.requiresKnowledgeSources===true
        ||item?.assessmentSpec?.requiresKnowledgeSources===true
        ||(Array.isArray(item?.requiredKnowledgeSourceIds)&&item.requiredKnowledgeSourceIds.length>0)));
      if(mode!=='STRICT_DOCS'&&!depends)return true;
      return Array.isArray(value)&&value.length>0&&value.every((id:unknown)=>typeof id==='string'&&id.trim().length>0);
    }
    case 'text': {
      if(question.id==='visualStyle'){
        if(typeof value==='string'&&value.trim())return true;
        const phases=Array.isArray(draft.phases)?draft.phases:[];
        const items=phases.flatMap((phase:any)=>(phase.items||[]).map((item:any)=>({phase,item})));
        if(!items.length)return false;
        return items.every(({phase,item}:any)=>{
          const spec=item.assessmentSpec||{},plan=item.supportPlan||spec.supportPlan;
          const mode=item.supportPlanMode||spec.supportPlanMode||(plan?(plan.type==='NONE'?'NONE':'CUSTOM'):'INHERIT');
          if(mode==='NONE')return true;
          if(mode==='CUSTOM')return Boolean(resolveItemSupportPlan(phase,item));
          return Boolean(phase.supportPlan?.questionIds?.includes(item.id)&&resolveItemSupportPlan(phase,item));
        });
      }
      return typeof value==='string'&&value.trim().length>0;
    }
    case 'number': return typeof value === 'number' && Number.isInteger(value)
      && value >= (question.minimum ?? Number.MIN_SAFE_INTEGER) && value <= (question.maximum ?? Number.MAX_SAFE_INTEGER);
    case 'hintsPolicy': return typeof value === 'string' && value.trim().length > 0
      && typeof draft.maxHints === 'number' && Number.isInteger(draft.maxHints)
      && draft.maxHints >= (question.minimum ?? 0) && draft.maxHints <= (question.maximum ?? 10);
    case 'evalMode':
    case 'hintGenerationMode': return typeof value === 'string' && question.validOptions?.includes(value) === true;
    case 'rubric': return Array.isArray(value) && value.length > 0
      && value.every((criterion:any)=>criterion&&typeof criterion.id==='string'&&criterion.id.trim()
        &&typeof criterion.name==='string'&&criterion.name.trim()
        &&typeof (criterion.desc??criterion.description)==='string'&&String(criterion.desc??criterion.description).trim()
        &&typeof criterion.weight==='number'&&Number.isFinite(criterion.weight)&&criterion.weight>0&&criterion.weight<=100)
      &&new Set(value.map((criterion:any)=>criterion.id)).size===value.length
      &&value.reduce((sum:number,criterion:any)=>sum+criterion.weight,0)===100;
    case 'example': return typeof draft.exampleQ === 'string' && draft.exampleQ.trim().length > 0
      && typeof draft.exampleA === 'string' && draft.exampleA.trim().length > 0;
  }
}

