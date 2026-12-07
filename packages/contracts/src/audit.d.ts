/**
 * Contratos de Auditoría, Trazabilidad y Cumplimiento Normativo (Circular 002/2024 SIC & Ley 1581)
 */
export interface AuditEventDto {
    id: string;
    tenantId: string;
    actorId: string;
    actorRole: 'admin' | 'docente' | 'estudiante' | 'system' | 'agent';
    action: string;
    entity: string;
    entityId: string;
    correlationId: string;
    timestamp: number;
    metadata?: Record<string, unknown>;
}
export interface AccessChainVerificationDto {
    userId: string;
    tenantId: string;
    resourceId: string;
    allowed: boolean;
    reason: string;
    chainSteps: {
        step: 'USER' | 'TENANT' | 'RESOURCE_MEMBERSHIP';
        passed: boolean;
        detail: string;
    }[];
}
//# sourceMappingURL=audit.d.ts.map