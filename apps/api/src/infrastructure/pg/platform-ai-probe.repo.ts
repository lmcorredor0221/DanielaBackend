import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';

function quotedName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de plataforma inválido.');
  return `"${value}"`;
}

/** Uses narrow control-schema capabilities; it never reads secrets or operation tables directly. */
export class PgPlatformAiProbeRepository {
  private readonly control: string;
  constructor(private readonly pool: pg.Pool, controlSchema: string) { this.control = quotedName(controlSchema); }

  async start(input: { actorId:string; operationId:string; tenantId:string; expectedVersion:number; idempotencyKey:string; requestHash:string; eventId:string; now:number }): Promise<Record<string,any>> {
    const result = await this.pool.query(
      `SELECT ${this.control}.platform_start_tenant_ai_probe($1,$2,$3,$4,$5,$6,$7,$8) AS result`,
      [input.actorId,input.operationId,input.tenantId,input.expectedVersion,input.idempotencyKey,input.requestHash,input.eventId,input.now]
    );
    return result.rows[0]?.result || { status:'NOT_FOUND' };
  }

  async get(actorId:string,tenantId:string,operationId:string):Promise<Record<string,any>> {
    const result = await this.pool.query(`SELECT ${this.control}.platform_read_tenant_ai_probe($1,$2,$3) AS result`,[actorId,tenantId,operationId]);
    return result.rows[0]?.result || { status:'NOT_FOUND' };
  }

  claim(tenantId:string,operationId:string,expectedVersion:number,now:number,leaseMs:number):Promise<Record<string,any>> {
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`SELECT ${this.control}.platform_claim_tenant_ai_probe($1,$2,$3,$4,$5) AS result`,
        [tenantId,operationId,expectedVersion,now,leaseMs]);
      return result.rows[0]?.result||{status:'NOT_FOUND'};
    });
  }

  complete(tenantId:string,operationId:string,outcome:'COMPLETED'|'FAILED'|'UNKNOWN',resultBody:Record<string,unknown>,now:number):Promise<Record<string,any>> {
    return withTenant(this.pool,tenantId,async client=>{
      const result=await client.query(`SELECT ${this.control}.platform_complete_tenant_ai_probe($1,$2,$3,$4::jsonb,$5) AS result`,
        [tenantId,operationId,outcome,JSON.stringify(resultBody),now]);
      return result.rows[0]?.result||{status:'NOT_FOUND'};
    });
  }
}
