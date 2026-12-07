import type { Store, Options, IncrementResponse } from 'express-rate-limit';
import type pg from 'pg';
import { getDbPool } from '../db/pool.js';

export class PgRateLimitStore implements Store {
  private windowMs: number = 60000;

  constructor(private readonly pool?: pg.Pool | (() => pg.Pool)) {}

  private getPool(): pg.Pool {
    if (typeof this.pool === 'function') {
      return this.pool();
    }
    if (this.pool && !(this.pool as any).ending && !(this.pool as any).ended) {
      return this.pool;
    }
    return getDbPool();
  }

  init(options: Options): void {
    this.windowMs = options.windowMs;
  }

  async increment(key: string): Promise<IncrementResponse> {
    const now = Date.now();
    const resetAt = now + this.windowMs;

    try {
      const p = this.getPool();
      const res = await p.query(
        `INSERT INTO rate_limits (key, count, reset_at)
         VALUES ($1, 1, $2)
         ON CONFLICT (key) DO UPDATE
         SET count = CASE
               WHEN rate_limits.reset_at < $3 THEN 1
               ELSE rate_limits.count + 1
             END,
             reset_at = CASE
               WHEN rate_limits.reset_at < $3 THEN $2
               ELSE rate_limits.reset_at
             END
         RETURNING count, reset_at;`,
        [key, resetAt, now]
      );

      const row = res.rows[0];
      return {
        totalHits: Number(row.count),
        resetTime: new Date(Number(row.reset_at))
      };
    } catch {
      return {
        totalHits: 1,
        resetTime: new Date(resetAt)
      };
    }
  }

  async decrement(key: string): Promise<void> {
    try {
      const p = this.getPool();
      await p.query(
        'UPDATE rate_limits SET count = GREATEST(0, count - 1) WHERE key = $1;',
        [key]
      );
    } catch {}
  }

  async resetKey(key: string): Promise<void> {
    try {
      const p = this.getPool();
      await p.query('DELETE FROM rate_limits WHERE key = $1;', [key]);
    } catch {}
  }

  async resetAll(): Promise<void> {
    try {
      const p = this.getPool();
      await p.query('TRUNCATE TABLE rate_limits;');
    } catch {}
  }
}
