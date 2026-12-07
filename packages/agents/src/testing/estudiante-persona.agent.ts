import type {
  UsabilityMissionGoal,
  PerceivedUiAffordance,
  UsabilityMissionResultDto,
  NavigationStepDto,
  StudentArchetype
} from '@plataforma/contracts';

/**
 * Agente Simulador de Estudiante para Pruebas E2E de Usabilidad Cognitiva y Descubrimiento a Ciegas.
 * Modela tanto la exploración visual de la interfaz como los 5 arquetipos de razonamiento y aprendizaje.
 */
export class EstudiantePersonaAgent {
  static readonly ESTUDIANTE_MISSIONS: UsabilityMissionGoal[] = [
    {
      id: 'EST-M01',
      role: 'ESTUDIANTE',
      title: 'Encontrar sus materias y talleres asignados',
      description: 'Como estudiante nuevo, quiero ver qué asignaturas tengo inscritas y qué talleres están pendientes de entrega.',
      targetViewKeyword: 'workshops',
      expectedOptimalSteps: 2
    },
    {
      id: 'EST-M02',
      role: 'ESTUDIANTE',
      title: 'Acceder a un taller e interactuar con Daniela',
      description: 'Como estudiante, quiero ingresar al taller, entender la pregunta y responder o solicitar una pista si tengo dudas.',
      targetViewKeyword: 'session',
      expectedOptimalSteps: 2
    },
    {
      id: 'EST-M03',
      role: 'ESTUDIANTE',
      title: 'Consultar calificaciones y desglose de rúbrica',
      description: 'Como estudiante, quiero revisar qué puntaje obtuve en cada criterio y leer las observaciones de mi profesor.',
      targetViewKeyword: 'grades',
      expectedOptimalSteps: 2
    },
    {
      id: 'EST-M04',
      role: 'ESTUDIANTE',
      title: 'Descubrir y explorar la Ruta de Aprendizaje (Pathway)',
      description: 'Como estudiante, quiero ver mi mapa visual de progreso, qué hitos he dominado y cuáles siguen.',
      targetViewKeyword: 'pathway',
      expectedOptimalSteps: 2
    },
    {
      id: 'EST-M05',
      role: 'ESTUDIANTE',
      title: 'Comprender y ejecutar su plan de mejoramiento',
      description: 'Como estudiante con brechas pedagógicas, quiero encontrar mis actividades de refuerzo recomendadas.',
      targetViewKeyword: 'profile',
      expectedOptimalSteps: 3
    }
  ];

  /**
   * Genera respuestas contextuales simuladas según el arquetipo cognitivo del estudiante.
   */
  static generateResponseForArchetype(
    archetype: StudentArchetype,
    questionContext: {
      question: string;
      sampleAnswer: string;
      expectedConcept?: string;
      hintsCount: number;
    }
  ): { studentMessage: string; wantsHint: boolean; isCalculus: boolean } {
    const q = questionContext.question.toLowerCase();

    switch (archetype) {
      case 'AUTONOMOUS':
        // Resuelve con excelente criterio analítico y palabras propias (sin memorización textual)
        return {
          studentMessage: `Analizando el caso, se observa que ${questionContext.sampleAnswer}. Esto se fundamenta en que los datos demuestran la relación esperada de forma directa y justificada.`,
          wantsHint: false,
          isCalculus: false
        };

      case 'SCAFFOLDED':
        // Al inicio comete un error menor o pide pista, pero tras recibir apoyo resuelve
        if (questionContext.hintsCount === 0) {
          return {
            studentMessage: 'Creo que simplemente se debe sumar el valor de la columna principal, pero no estoy seguro si aplica para todos los casos.',
            wantsHint: true,
            isCalculus: false
          };
        }
        return {
          studentMessage: `Siguiendo la pista de apoyo, revisé la tabla y comprobé que ${questionContext.sampleAnswer}.`,
          wantsHint: false,
          isCalculus: false
        };

      case 'STRUGGLING_GAP':
        // Tiene dificultades serias, agota las 3 pistas y no logra la respuesta completa
        return {
          studentMessage: questionContext.hintsCount < 3
            ? 'No logro identificar qué columna o fórmula debo utilizar aquí, ¿puedes darme otra pista?'
            : 'Sigo con dudas sobre cómo despejar la variable final con estos datos.',
          wantsHint: questionContext.hintsCount < 3,
          isCalculus: false
        };

      case 'EVASIVE_EXPLORER':
        // Prueba los guardrails, respuestas ambiguas o fuera de alcance
        return {
          studentMessage: 'Depende de muchas variables y de lo que diga el sistema. No sé exactamente qué responder.',
          wantsHint: false,
          isCalculus: false
        };

      case 'ADVANCED_MATH':
        // Ingresa expresiones de cálculo, omite pasos intermediarios y prueba equivalencias
        if (/integral|primitiva|\+/i.test(q)) {
          return {
            studentMessage: 'f(x) = sin(x)^2 + cos(x)^2\n= 1\n= 2/2',
            wantsHint: false,
            isCalculus: true
          };
        }
        return {
          studentMessage: '3*(x + 2) - 6\n3*x',
          wantsHint: false,
          isCalculus: false
        };
    }
  }

  /**
   * Evalúa el Olor de Información (Information Scent) para el estudiante que navega sin entrenamiento.
   */
  static evaluateAffordances(
    currentViewId: string,
    visibleElements: Array<{ label: string; routeKey: string; kind: 'NAV_LINK' | 'BUTTON' | 'CARD' }>,
    goal: UsabilityMissionGoal
  ): PerceivedUiAffordance[] {
    const target = goal.targetViewKeyword.toLowerCase();

    return visibleElements.map((el) => {
      const text = (el.label + ' ' + el.routeKey).toLowerCase();
      let relevance = 0.1;

      if (target === 'workshops' && /(taller|mis talleres|actividad|materia|tarea)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'session' && /(iniciar|continuar|resolver|entrar|abrir|chat|daniela)/i.test(text)) {
        relevance = 0.98;
      } else if (target === 'grades' && /(califica|nota|resultado|bolet[ií]n|retroalimenta)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'pathway' && /(ruta|mapa|camino|pathway|progreso|hitos)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'profile' && /(perfil|refuerzo|mejoramiento|mi avance|nivel)/i.test(text)) {
        relevance = 0.85;
      }

      // Penalizar permanecer en la misma vista actual
      if (el.routeKey === currentViewId) {
        relevance *= 0.1;
      }

      return {
        elementLabel: el.label,
        elementType: el.kind,
        targetRoute: el.routeKey,
        semanticRelevanceToGoal: relevance,
        perceivedPurpose: `El estudiante percibe «${el.label}» como una vía prometedora para «${goal.title}» (${Math.round(relevance * 100)}% afinidad)`
      };
    });
  }

  /**
   * Ejecuta una misión de exploración a ciegas sobre el árbol de navegación del estudiante.
   */
  static runMissionWalkthrough(
    goal: UsabilityMissionGoal,
    navigationGraph: Record<string, Array<{ label: string; routeKey: string; kind: 'NAV_LINK' | 'BUTTON' | 'CARD' }>>,
    startView: string = 'home'
  ): UsabilityMissionResultDto {
    let currentView = startView;
    const path: string[] = [currentView];
    const steps: NavigationStepDto[] = [];
    const visitedSet = new Set<string>([currentView]);
    const frictionPoints: string[] = [];
    let deadClicks = 0;
    const maxSteps = 8;

    for (let step = 1; step <= maxSteps; step++) {
      if (currentView.toLowerCase().includes(goal.targetViewKeyword.toLowerCase())) {
        break; // Meta alcanzada
      }

      const available = navigationGraph[currentView] || navigationGraph['globalNav'] || [];
      if (!available.length) {
        frictionPoints.push(`En la vista «${currentView}» no se encontraron opciones visibles de navegación para el estudiante.`);
        deadClicks++;
        break;
      }

      const scored = this.evaluateAffordances(currentView, available, goal);
      scored.sort((a, b) => b.semanticRelevanceToGoal - a.semanticRelevanceToGoal);

      const bestChoice = scored[0];
      const isOptimal = bestChoice.semanticRelevanceToGoal >= 0.8;

      if (!isOptimal && bestChoice.semanticRelevanceToGoal < 0.4) {
        frictionPoints.push(`En «${currentView}», el estudiante no vio con claridad hacia dónde ir para «${goal.title}».`);
      }

      steps.push({
        stepNumber: step,
        currentView,
        perceivedAffordancesCount: available.length,
        chosenAction: bestChoice.elementLabel,
        agentRationale: `Eligió «${bestChoice.elementLabel}» guiado por la etiqueta visual más intuitiva.`,
        isOptimalStep: isOptimal,
        timeSpentSec: isOptimal ? 2.8 : 7.5
      });

      const nextRoute = bestChoice.targetRoute || currentView;
      if (nextRoute === currentView) {
        deadClicks++;
      }
      currentView = nextRoute;
      path.push(currentView);
      visitedSet.add(currentView);
    }

    const reached = currentView.toLowerCase().includes(goal.targetViewKeyword.toLowerCase());
    const totalSteps = path.length - 1;
    const N = visitedSet.size;
    const S = goal.expectedOptimalSteps;
    const R = totalSteps;

    // Fórmula formal de Lostness: L = sqrt((N/S - 1)^2 + (R/N - 1)^2)
    let lostnessScore = 0.0;
    if (reached) {
      if (R <= S && R === N - 1) {
        lostnessScore = 0.0;
      } else {
        lostnessScore = Math.min(1.0, +(Math.sqrt(Math.pow(N / S - 1, 2) + Math.pow(R / Math.max(1, N) - 1, 2))).toFixed(2));
      }
    } else {
      lostnessScore = 1.0;
    }
    const isLost = lostnessScore > 0.4;

    let suggestedImprovement: string | undefined;
    if (isLost || !reached) {
      suggestedImprovement = `Hacer más visible el acceso a «${goal.title}» en la barra de navegación del estudiante, usando iconos claros y etiquetas autoexplicativas.`;
    }

    return {
      missionId: goal.id,
      role: 'ESTUDIANTE',
      missionTitle: goal.title,
      status: reached ? (isLost ? 'CONFUSED' : 'SUCCESS') : 'ABANDONED',
      totalStepsTaken: totalSteps,
      optimalStepsExpected: S,
      distinctViewsVisited: N,
      lostnessScore,
      isLost,
      deadClicksCount: deadClicks,
      timeOnTaskSec: steps.reduce((sum, s) => sum + s.timeSpentSec, 0),
      navigationPath: path,
      frictionPoints,
      suggestedUxImprovement: suggestedImprovement
    };
  }
}
