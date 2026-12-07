/**
 * Eventos de Dominio Idempotentes para el Event Bus y Colas Asíncronas
 */
export type DomainEventType = 'workshop.draft.created' | 'workshop.updated' | 'workshop.published' | 'session.started' | 'session.turn.recorded' | 'session.paused' | 'session.submitted' | 'evidence.created' | 'evaluation.requested' | 'evaluation.proposed' | 'evaluation.approved' | 'evaluation.modified' | 'evaluation.published' | 'intervention.proposed' | 'intervention.approved' | 'intervention.started' | 'intervention.completed' | 'profile.updated' | 'notification.requested';
export interface DomainEvent<TPayload = Record<string, unknown>> {
    eventId: string;
    eventType: DomainEventType;
    tenantId: string;
    actorId: string;
    aggregateId: string;
    correlationId: string;
    occurredAt: number;
    schemaVersion: string;
    payload: TPayload;
}
//# sourceMappingURL=events.d.ts.map