import type { AuditEventDto } from '@plataforma/contracts';

export interface AuditRepository {
  append(event: AuditEventDto): Promise<void>;
  listByTenant(tenantId: string, limit?: number): Promise<AuditEventDto[]>;
}

export class InMemoryAuditRepository implements AuditRepository {
  private events: AuditEventDto[] = [];

  async append(event: AuditEventDto): Promise<void> {
    this.events.unshift(event);
  }

  async listByTenant(tenantId: string, limit = 50): Promise<AuditEventDto[]> {
    return this.events.filter((e) => e.tenantId === tenantId).slice(0, limit);
  }
}

export class AuditLogger {
  constructor(private readonly repo: AuditRepository) {}

  async log(event: Omit<AuditEventDto, 'id' | 'timestamp'>): Promise<AuditEventDto> {
    const entry: AuditEventDto = {
      ...event,
      id: `au_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
      timestamp: Date.now()
    };
    await this.repo.append(entry);
    return entry;
  }
}
