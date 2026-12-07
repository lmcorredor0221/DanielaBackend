import type pg from 'pg';

export class PgPlatformOperationsRepository {
  constructor(private readonly pool: pg.Pool, private readonly schema: string) {}

  async snapshot(actorId: string, tenantId: string | undefined, from: number, to: number): Promise<Record<string, any>> {
    const result = await this.pool.query(
      `SELECT "${this.schema}".platform_operations_snapshot($1,$2,$3,$4) AS result`,
      [actorId, tenantId || null, from, to]
    );
    return result.rows[0]?.result || { status: 'UNAVAILABLE' };
  }
}
