import { ValidationError } from '../errors.js';
import type { LearningSessionDto, SessionStatus, ChatMessageDto } from '@plataforma/contracts';

export class LearningSession {
  constructor(
    public readonly id: string,
    public readonly tenantId: string,
    public readonly studentId: string,
    public readonly assignmentId: string,
    public readonly workshopVersionNumber: number, // Inmutable fijada al iniciar
    public currentPhaseIndex: number = 0,
    public currentItemIndex: number = 0,
    public attemptsCount: number = 0,
    public hintsCount: number = 0,
    public totalAttempts: number = 0,
    public totalHints: number = 0,
    public status: SessionStatus = 'ACTIVE',
    public readonly startedAt: number = Date.now(),
    public lastActivityAt: number = Date.now(),
    public log: ChatMessageDto[] = [],
    public version: number = 1,
    public readonly scoringPolicy: 'RUBRIC_LEGACY'|'QUESTION_HELP_V1' = 'RUBRIC_LEGACY',
    public readonly policySnapshot: unknown = null
  ) {
    this.validate();
  }

  private validate(): void {
    if (!this.id || !this.id.trim()) throw new ValidationError('El ID de sesión es obligatorio.');
    if (!this.tenantId || !this.tenantId.trim()) throw new ValidationError('El ID del tenant es obligatorio.');
    if (!this.studentId || !this.studentId.trim()) throw new ValidationError('El ID del estudiante es obligatorio.');
    if (!this.assignmentId || !this.assignmentId.trim()) throw new ValidationError('El ID de la asignación es obligatorio.');
    if (this.workshopVersionNumber <= 0) throw new ValidationError('La versión del taller debe ser mayor a 0.');
  }

  static create(params: Omit<LearningSessionDto, 'startedAt' | 'lastActivityAt' | 'totalAttempts' | 'totalHints' | 'attemptsCount' | 'hintsCount' | 'currentPhaseIndex' | 'currentItemIndex' | 'log' | 'status'> & {
    status?: SessionStatus;
    log?: ChatMessageDto[];
  }): LearningSession {
    const now = Date.now();
    return new LearningSession(
      params.id,
      params.tenantId,
      params.studentId,
      params.assignmentId,
      params.workshopVersionNumber,
      0,
      0,
      0,
      0,
      0,
      0,
      params.status ?? 'ACTIVE',
      now,
      now,
      params.log ?? [],
      1,
      params.scoringPolicy ?? 'RUBRIC_LEGACY'
    );
  }

  addMessage(role: ChatMessageDto['role'], text: string): void {
    this.log.push({ role, text, timestamp: Date.now() });
    this.lastActivityAt = Date.now();
  }

  recordAttempt(): void {
    this.attemptsCount++;
    this.totalAttempts++;
    this.lastActivityAt = Date.now();
  }

  recordHint(): void {
    this.hintsCount++;
    this.totalHints++;
    this.lastActivityAt = Date.now();
  }

  resetItemProgress(): void {
    this.attemptsCount = 0;
    this.hintsCount = 0;
  }

  pause(): void {
    if (this.status === 'COMPLETED' || this.status === 'SUBMITTED') {
      throw new ValidationError('No se puede pausar una sesión ya entregada o completada.');
    }
    this.status = 'PAUSED';
    this.lastActivityAt = Date.now();
  }

  resume(): void {
    if (this.status === 'PAUSED') {
      this.status = 'ACTIVE';
      this.lastActivityAt = Date.now();
    }
  }

  complete(): void {
    this.status = 'COMPLETED';
    this.lastActivityAt = Date.now();
  }

  toDto(): LearningSessionDto {
    return {
      id: this.id,
      scoringPolicy:this.scoringPolicy,
      tenantId: this.tenantId,
      studentId: this.studentId,
      assignmentId: this.assignmentId,
      workshopVersionNumber: this.workshopVersionNumber,
      currentPhaseIndex: this.currentPhaseIndex,
      currentItemIndex: this.currentItemIndex,
      attemptsCount: this.attemptsCount,
      hintsCount: this.hintsCount,
      totalAttempts: this.totalAttempts,
      totalHints: this.totalHints,
      status: this.status,
      startedAt: this.startedAt,
      lastActivityAt: this.lastActivityAt,
      log: JSON.parse(JSON.stringify(this.log))
    };
  }
}
