import type { PlatformOperationsQueryInput } from '@plataforma/contracts';
import type { PgPlatformOperationsRepository } from '../../infrastructure/pg/platform-operations.repo.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const n = (value: unknown): number => value == null ? 0 : Number(value) || 0;
const nullable = (value: unknown): number | null => value == null ? null : n(value);

function source(value: any, extra: string[] = []) {
  return {
    pending: n(value?.pending), startedInWindow: n(value?.startedInWindow),
    completedInWindow: n(value?.completedInWindow), failedInWindow: n(value?.failedInWindow),
    ...(value?.cancelledInWindow !== undefined ? { cancelledInWindow: n(value.cancelledInWindow) } : {}),
    ...(value?.uncertainInWindow !== undefined ? { uncertainInWindow: n(value.uncertainInWindow) } : {}),
    ...(value?.unknownInWindow !== undefined ? { unknownInWindow: n(value.unknownInWindow) } : {}),
    ...(value?.pendingPublication !== undefined ? { pendingPublication: n(value.pendingPublication) } : {}),
    ...(value?.eventsCreated !== undefined ? { eventsCreated: n(value.eventsCreated) } : {}),
    ...(value?.publishedInWindow !== undefined ? { publishedInWindow: n(value.publishedInWindow) } : {}),
    ...(value?.otherStatusInWindow !== undefined ? { otherStatusInWindow: n(value.otherStatusInWindow) } : {}),
    ...(value?.oldestPendingAt !== undefined ? { oldestPendingAt: nullable(value.oldestPendingAt) } : {}),
    ...(extra.includes('duration') ? {
      p50DurationMs: nullable(value?.p50DurationMs), p95DurationMs: nullable(value?.p95DurationMs),
      durationSamples: n(value?.durationSamples)
    } : {})
  };
}

export class PlatformOperationsService {
  constructor(private readonly repository: PgPlatformOperationsRepository) {}

  async snapshot(actorId: string, input: PlatformOperationsQueryInput) {
    const to = input.to ?? Date.now();
    const from = input.from ?? to - 30 * DAY_MS;
    const result = await this.repository.snapshot(actorId, input.tenantId, from, to);
    if (result.status === 'TENANT_NOT_FOUND') throw Object.assign(new Error('No existe la institución indicada.'), { code: 'TENANT_NOT_FOUND' });
    if (result.status !== 'OK') throw Object.assign(new Error('La consulta de operación no está disponible.'), { code: 'PLATFORM_OPERATIONS_UNAVAILABLE' });

    const tenants = (result.tenants || []).map((row: any) => ({
      tenantId: String(row.tenantId), name: String(row.name || ''), status: String(row.status || 'UNKNOWN'),
      operations: {
        authoring: source(row.operations?.authoring, ['duration']),
        workshopGeneration: source(row.operations?.workshopGeneration),
        documentExtraction: source(row.operations?.documentExtraction),
        courseKnowledge: source(row.operations?.courseKnowledge),
        tutorTurns: source(row.operations?.tutorTurns),
        outboxPublication: source(row.operations?.outboxPublication)
      },
      adoption: {
        activeStudents: n(row.adoption?.activeStudents), interactions: n(row.adoption?.interactions),
        workshopStudents: n(row.adoption?.workshopStudents), tutorStudents: n(row.adoption?.tutorStudents),
        reinforcementStudents: n(row.adoption?.reinforcementStudents), licensedStudents: n(row.adoption?.licensedStudents)
      },
      aiLatency: { samples: n(row.aiLatency?.samples), p50Ms: nullable(row.aiLatency?.p50Ms), p95Ms: nullable(row.aiLatency?.p95Ms) }
    }));
    return {
      success: true, generatedAt: n(result.generatedAt), asOf: n(result.asOf),
      window: { from: n(result.from), to: n(result.to), timezone: 'America/Bogota' },
      tenantCount: n(result.tenantCount), truncated: Boolean(result.truncated), tenants,
      quality: {
        adoptionBasis: 'ACCEPTED_INTERACTION_PSEUDONYMOUS_STUDENT_KEY', accountActivity: 'NOT_AVAILABLE',
        outboxIsPgBossBacklog: false, aiLatencyBasis: 'RECORDED_NON_SIMULATED_CALLS'
      }
    };
  }
}
