import type {
  UsabilityMissionGoal,
  PerceivedUiAffordance,
  UsabilityMissionResultDto,
  NavigationStepDto
} from '@plataforma/contracts';

/**
 * Agente Simulador de Docente para Pruebas E2E de Usabilidad y Descubrimiento a Ciegas.
 * No utiliza rutas predefinidas fijas; percibe la interfaz y razona mediante Information Foraging.
 */
export class DocentePersonaAgent {
  static readonly DOCENTE_MISSIONS: UsabilityMissionGoal[] = [
    {
      id: 'DOC-M01',
      role: 'DOCENTE',
      title: 'Crear y configurar un nuevo taller curricular',
      description: 'Como docente nuevo, quiero encontrar dónde crear un taller, ingresar el objetivo y configurar la rúbrica.',
      targetViewKeyword: 'create',
      expectedOptimalSteps: 2
    },
    {
      id: 'DOC-M02',
      role: 'DOCENTE',
      title: 'Consultar alertas de aprendizaje y semáforo grupal',
      description: 'Como docente, quiero revisar el rendimiento del grupo e identificar qué estudiantes están en zona roja o amarilla.',
      targetViewKeyword: 'group',
      expectedOptimalSteps: 2
    },
    {
      id: 'DOC-M03',
      role: 'DOCENTE',
      title: 'Revisar evidencias y calibrar notas de rúbrica',
      description: 'Como docente, quiero revisar las propuestas de evaluación de la IA y publicar la nota oficial.',
      targetViewKeyword: 'review',
      expectedOptimalSteps: 2
    },
    {
      id: 'DOC-M04',
      role: 'DOCENTE',
      title: 'Gestionar planes de mejoramiento y refuerzo',
      description: 'Como docente, quiero ver las brechas pedagógicas registradas de un estudiante y orientar su plan de refuerzo.',
      targetViewKeyword: 'student',
      expectedOptimalSteps: 3
    }
  ];

  /**
   * Evalúa las opciones visibles en una pantalla dada y calcula el 'Olor de Información' (Information Scent)
   * hacia la meta del docente sin conocer la estructura previa.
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

      if (target === 'create' && /(crear|nuevo|diseñ|autor|asistente|\+)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'group' && /(grupo|alerta|sem[aá]foro|kpi)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'review' && /(revisi[oó]n|evalua|califica|evidencia|calibra)/i.test(text)) {
        relevance = 0.95;
      } else if (target === 'student' && /(estudiante|ficha|perfil|alumno|seguimiento)/i.test(text)) {
        relevance = 0.90;
      } else if (/(taller|materia|asignatura)/i.test(text)) {
        relevance = 0.4;
      }

      // Penalizar permanecer en la misma vista actual (evita clics muertos o bucles estériles)
      if (el.routeKey === currentViewId) {
        relevance *= 0.1;
      }

      return {
        elementLabel: el.label,
        elementType: el.kind,
        targetRoute: el.routeKey,
        semanticRelevanceToGoal: relevance,
        perceivedPurpose: `El elemento «${el.label}» parece relacionado con la meta con afinidad ${Math.round(relevance * 100)}%`
      };
    });
  }

  /**
   * Ejecuta una misión de exploración a ciegas sobre el árbol de navegación del docente.
   */
  static runMissionWalkthrough(
    goal: UsabilityMissionGoal,
    navigationGraph: Record<string, Array<{ label: string; routeKey: string; kind: 'NAV_LINK' | 'BUTTON' | 'CARD' }>>,
    startView: string = 'workshops'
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
        frictionPoints.push(`En la vista «${currentView}» no se encontraron opciones visibles de navegación.`);
        deadClicks++;
        break;
      }

      const scored = this.evaluateAffordances(currentView, available, goal);
      // Ordenar por olor de información
      scored.sort((a, b) => b.semanticRelevanceToGoal - a.semanticRelevanceToGoal);

      const bestChoice = scored[0];
      const isOptimal = bestChoice.semanticRelevanceToGoal >= 0.8;

      if (!isOptimal && bestChoice.semanticRelevanceToGoal < 0.4) {
        frictionPoints.push(`Bajo olor de información en «${currentView}»: el docente dudó entre opciones poco claras.`);
      }

      steps.push({
        stepNumber: step,
        currentView,
        perceivedAffordancesCount: available.length,
        chosenAction: bestChoice.elementLabel,
        agentRationale: `Seleccionó «${bestChoice.elementLabel}» por tener la mayor coherencia semántica con «${goal.title}»`,
        isOptimalStep: isOptimal,
        timeSpentSec: isOptimal ? 3.5 : 9.0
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
    // Si el usuario llega en la ruta óptima o menor sin desvíos (R == N <= S), Lostness es 0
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
      suggestedImprovement = `Optimizar el llamado a la acción (CTA) hacia «${goal.title}» desde «${startView}», asegurando que la etiqueta sea autoexplicativa en el menú principal.`;
    }

    return {
      missionId: goal.id,
      role: 'DOCENTE',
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
