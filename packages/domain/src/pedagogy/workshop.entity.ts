import { ValidationError } from '../errors.js';
import { publicSupportPlan, brokenGraphInput, resolveRawItemSupportPlan } from '@plataforma/contracts';
import type {
  WorkshopDto,
  WorkshopConfigDto,
  WorkshopVersionDto,
  StudentWorkshopViewDto,
  StudentWorkshopPhaseDto,
  StudentWorkshopItemDto
} from '@plataforma/contracts';

export interface ActiveStudentSessionInfo {
  currentPhaseIndex?: number;
  currentItemIndex?: number;
  hintsCount?: number;
  hintsReleased?: string[];
  requestedGraph?: string;
  struggling?: boolean;
}

/**
 * Transforma una versión/configuración de taller a la vista de estudiante sin soluciones (T053 Anti-Spoiler).
 * Garantiza que jamás se filtren `expectedAnswerRegexes`, `expect`, `explain`, `explanation`,
 * `sampleAnswer`, `solution*` ni pistas no liberadas.
 */
export function toStudentView(
  workshop: {
    id: string;
    title: string;
    subjectId: string;
    config: any;
  },
  assignment: {
    id: string;
    publishedVersionNumber: number;
    dueDate?: number;
    isGraded?: boolean;
    evalMode?: string;
  },
  session?: ActiveStudentSessionInfo | null
): StudentWorkshopViewDto {
  const cfg = workshop.config || {};
  const rawPhases = Array.isArray(cfg.phases) ? cfg.phases : [];

  const currentPhase = session?.currentPhaseIndex ?? 0;
  const currentItem = session?.currentItemIndex ?? 0;
  const currentHintsCount = session?.hintsCount ?? 0;

  const phases: StudentWorkshopPhaseDto[] = rawPhases.map((phase: any, pIdx: number) => {
    const rawItems = Array.isArray(phase.items) ? phase.items : [];
    const items: StudentWorkshopItemDto[] = rawItems.map((item: any, iIdx: number) => {
      const allHints: string[] = Array.isArray(item.hints) ? item.hints : [];
      let unlockedHints: string[] = [];

      // Si la sesión ya liberó pistas explícitas
      if (session?.hintsReleased && Array.isArray(session.hintsReleased)) {
        unlockedHints = session.hintsReleased;
      } else if (pIdx < currentPhase || (pIdx === currentPhase && iIdx < currentItem)) {
        // Ítems ya superados: no exponemos pistas adicionales si no se registraron
        unlockedHints = [];
      } else if (pIdx === currentPhase && iIdx === currentItem) {
        // Ítem actual: solo las pistas desbloqueadas (hasta currentHintsCount)
        unlockedHints = allHints.slice(0, Math.min(currentHintsCount, allHints.length));
      }
      // Redact before computing coordinates. Only server session state authorizes deferred help.
      const raw=resolveRawItemSupportPlan(phase,item) as any;
      const graph=raw?.type==='FUNCTION_GRAPH',active=pIdx===currentPhase&&iIdx===currentItem;
      const optional=graph&&raw.usage!=='REQUIRED_INPUT'&&raw.trigger!=='INITIAL';
      const available=optional&&active&&(raw.trigger!=='WHEN_STUCK'||session?.struggling===true);
      const show=!graph||active&&(!optional||available&&!!item.id&&session?.requestedGraph===item.id);
      const supportPlan=show?publicSupportPlan(phase,item):undefined;

      return {
        id: item.id,
        itemIndex: iIdx,
        question: String(item.question || item.q || '').trim(),
        ...(typeof item.scenario === 'string' && item.scenario.trim()
          ? { scenario: item.scenario.trim() }
          : {}),
        competencyId: item.competencyId || item.comp || null,
        ...(supportPlan?{supportPlan}:{}),
        ...(graph?{hasGraph:true,...(raw.usage==='REQUIRED_INPUT'?{graphRequired:true}:{})}:{}),
        ...(available&&!supportPlan?{graphAvailable:true}:{}),
        ...(active&&brokenGraphInput(phase,item)?{materialUnavailable:true}:{}),
        unlockedHints,
        totalHintsAvailable: allHints.length
      };
    });

    return {
      phaseIndex: pIdx,
      name: String(phase.name || `Fase ${pIdx + 1}`).trim(),
      items
    };
  });

  return {
    ...(['es','en','fr','pt'].includes(cfg.language??cfg.lang)?{language:cfg.language??cfg.lang}:{}),
    assignmentId: assignment.id,
    workshopId: workshop.id,
    versionNumber: assignment.publishedVersionNumber,
    title: String(cfg.title || workshop.title),
    objective: String(cfg.objective || '').trim(),
    subjectId: workshop.subjectId,
    dueDate: Number(assignment.dueDate || 0),
    isGraded: assignment.isGraded !== false,
    evalMode: assignment.evalMode || cfg.evalMode || 'Híbrida',
    currentPhaseIndex: session?.currentPhaseIndex,
    currentItemIndex: session?.currentItemIndex,
    phases
  };
}

export class Workshop {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly subjectId: string,
    public title: string,
    public status: 'DRAFT' | 'IN_REVIEW' | 'PUBLISHED' | 'ARCHIVED',
    public publishedVersionNumber: number | null,
    public config: WorkshopConfigDto,
    public versions: WorkshopVersionDto[] = []
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID del taller es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.subjectId || !this.subjectId.trim()) throw new ValidationError('El ID de la materia es obligatorio.');
    if (!this.title || !this.title.trim()) throw new ValidationError('El título del taller es obligatorio.');
  }

  static create(params: Omit<WorkshopDto, 'publishedVersionNumber' | 'versions' | 'status'> & {
    status?: 'DRAFT' | 'IN_REVIEW' | 'PUBLISHED' | 'ARCHIVED';
    publishedVersionNumber?: number | null;
    versions?: WorkshopVersionDto[];
  }): Workshop {
    return new Workshop(
      params.id,
      params.tenantId,
      params.subjectId,
      params.title,
      params.status ?? 'DRAFT',
      params.publishedVersionNumber ?? null,
      params.config,
      params.versions ?? []
    );
  }

  /**
   * Genera un snapshot inmutable de versión (WorkshopVersion)
   */
  createVersionSnapshot(
    createdById: string,
    changeNote: string,
    tutorPromptSpec: string,
    evaluatorPromptSpec: string
  ): WorkshopVersionDto {
    const nextVer = (this.versions.length ? this.versions[this.versions.length - 1].versionNumber : 0) + 1;
    const version: WorkshopVersionDto = {
      versionNumber: nextVer,
      workshopId: this.id,
      createdAt: Date.now(),
      createdById,
      changeNote,
      config: JSON.parse(JSON.stringify(this.config)),
      tutorPromptSpec,
      evaluatorPromptSpec
    };
    this.versions.push(version);
    return version;
  }

  publish(createdById: string, changeNote = 'Publicación de versión'): number {
    if (!this.config.objective || !this.config.objective.trim()) {
      throw new ValidationError('No se puede publicar un taller sin objetivo pedagógico.');
    }
    if (!this.config.phases || !this.config.phases.length) {
      throw new ValidationError('No se puede publicar un taller sin fases de aprendizaje.');
    }

    // Si no tiene versión o la config cambió, creamos una nueva versión inmutable
    const latest = this.versions[this.versions.length - 1];
    let vNumber = latest ? latest.versionNumber : 0;
    if (!latest || JSON.stringify(latest.config) !== JSON.stringify(this.config)) {
      const newV = this.createVersionSnapshot(
        createdById,
        changeNote,
        `TutorPromptSpec: ${this.title}`,
        `EvaluatorPromptSpec: ${this.title}`
      );
      vNumber = newV.versionNumber;
    }

    this.publishedVersionNumber = vNumber;
    this.status = 'PUBLISHED';
    return vNumber;
  }

  archive(): void {
    this.status = 'ARCHIVED';
  }

  toStudentView(
    assignment: {
      id: string;
      publishedVersionNumber: number;
      dueDate?: number;
      isGraded?: boolean;
      evalMode?: string;
    },
    session?: ActiveStudentSessionInfo | null
  ): StudentWorkshopViewDto {
    return toStudentView(
      {
        id: this.id,
        title: this.title,
        subjectId: this.subjectId,
        config: this.config
      },
      assignment,
      session
    );
  }

  toDto(): WorkshopDto {
    return {
      id: this.id,
      tenantId: this.tenantId,
      subjectId: this.subjectId,
      title: this.title,
      status: this.status,
      publishedVersionNumber: this.publishedVersionNumber,
      config: JSON.parse(JSON.stringify(this.config)),
      versions: JSON.parse(JSON.stringify(this.versions))
    };
  }
}
