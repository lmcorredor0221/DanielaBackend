import type pg from 'pg';
import type { PlatformAnalyticsExportFilters, PlatformAnalyticsFilters, PlatformAnalyticsView, PlatformInstitutionComparisonInput } from '@plataforma/contracts';

function schemaName(value:string):string {
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de control analítico inválido.');
  return `"${value}"`;
}

export class PgPlatformAnalyticsRepository {
  private readonly control:string;
  constructor(private readonly pool:pg.Pool,controlSchema:string){this.control=schemaName(controlSchema);}

  async read(actorId:string,view:PlatformAnalyticsView,filters:PlatformAnalyticsFilters):Promise<Record<string,any>> {
    const result=await this.pool.query(`SELECT ${this.control}.platform_analytics_read(
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS result`,[
      actorId,view,filters.groupBy,filters.tenantId||null,filters.from,filters.to,filters.timezone,
      filters.provider||null,filters.model||null,filters.feature||null,filters.includeSimulated,filters.limit
    ]);
    return result.rows[0]?.result||{status:'UNAVAILABLE'};
  }

  async compare(actorId:string,input:PlatformInstitutionComparisonInput):Promise<Record<string,any>> {
    const result=await this.pool.query(`SELECT ${this.control}.platform_institution_comparison(
      $1,$2::jsonb,$3,$4,$5,$6,$7,$8,$9,$10) AS result`,[
      actorId,JSON.stringify(input.pairs),input.mode,input.from??null,input.to??null,input.firstDays??null,
      input.provider??null,input.model??null,input.feature??null,input.includeSimulated
    ]);
    return result.rows[0]?.result||{status:'UNAVAILABLE'};
  }

  async exportCalls(actorId:string,input:PlatformAnalyticsExportFilters,isCancelled:()=>boolean=()=>false):Promise<Record<string,any>> {
    const client=await this.pool.connect();
    try {
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const counted=await client.query(`SELECT ${this.control}.platform_analytics_export_count(
        $1,$2,$3,$4,$5,$6,$7,$8,$9) AS result`,[
        actorId,input.tenantId||null,input.from,input.to,input.timezone,input.provider||null,
        input.model||null,input.feature||null,input.includeSimulated
      ]);
      const countResult=counted.rows[0]?.result||{status:'UNAVAILABLE'};
      if(countResult.status!=='OK'){
        await client.query('ROLLBACK');
        return countResult;
      }
      const count=Number(countResult.count);
      if(count>10_000){
        await client.query('COMMIT');
        return {status:'TOO_MANY_ROWS',count,asOf:Number(countResult.asOf)};
      }
      const rows:any[]=[];
      let cursor:{createdAt:number;tenantId:string;id:string}|null=null;
      while(rows.length<count){
        if(isCancelled())throw Object.assign(new Error('La descarga fue cancelada.'),{code:'PLATFORM_EXPORT_CANCELLED'});
        const pageResult:any=await client.query(`SELECT ${this.control}.platform_analytics_export_page(
          $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) AS result`,[
          actorId,input.tenantId||null,input.from,input.to,input.provider||null,input.model||null,
          input.feature||null,input.includeSimulated,cursor?.createdAt??null,cursor?.tenantId??null,cursor?.id??null,500
        ]);
        const payload:Record<string,any>=pageResult.rows[0]?.result||{status:'UNAVAILABLE'};
        if(payload.status!=='OK'){
          await client.query('ROLLBACK');
          return payload;
        }
        const pageRows:any[]=Array.isArray(payload.rows)?payload.rows:[];
        if(pageRows.length===0)throw Object.assign(new Error('La instantánea del ledger cambió durante la exportación.'),{code:'PLATFORM_EXPORT_SNAPSHOT_INCOMPLETE'});
        rows.push(...pageRows);
        const last:any=pageRows[pageRows.length-1];
        cursor={createdAt:Number(last.created_at),tenantId:String(last.tenant_id),id:String(last.id)};
      }
      if(isCancelled())throw Object.assign(new Error('La descarga fue cancelada.'),{code:'PLATFORM_EXPORT_CANCELLED'});
      if(rows.length!==count)throw Object.assign(new Error('El conteo no coincide con las páginas de exportación.'),{code:'PLATFORM_EXPORT_COUNT_MISMATCH'});
      await client.query('COMMIT');
      return {status:'OK',rows,count,asOf:Number(countResult.asOf)};
    }catch(error){
      try{await client.query('ROLLBACK');}catch{/* conservar el error original */}
      throw error;
    }finally{client.release();}
  }

  async recordExportAudit(input:{id:string;actorId:string;tenantId?:string;outcome:'SUCCESS'|'FAILED';reason?:string;correlationId:string;metadata:Record<string,unknown>;createdAt:number}):Promise<void>{
    await this.pool.query(`INSERT INTO ${this.control}.audit_events
      (id,actor_id,action,target_tenant_id,entity,entity_id,outcome,reason,correlation_id,metadata,created_at)
      VALUES($1,$2,'PLATFORM_ANALYTICS_EXPORT',$3,'ai_usage_export',$4,$5,$6,$7,$8::jsonb,$9)`,[
      input.id,input.actorId,input.tenantId||null,input.correlationId,input.outcome,input.reason||null,
      input.correlationId,JSON.stringify(input.metadata),input.createdAt
    ]);
  }
}
