import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { OutboxWorker, type BossClient } from './outbox-worker.js';

export interface PlatformProbeOutboxOptions {
  controlSchema?:string;
  queuePrefix?:string;
  pollIntervalMs?:number;
  batchSize?:number;
  maxTenantsPerScan?:number;
}

function quotedSchema(value:string):string{
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value))throw new Error('Esquema de plataforma inválido.');
  return `"${value}"`;
}

/**
 * Dedicated cross-tenant dispatcher for one event type only. Candidate lookup
 * returns tenant IDs through a narrow SECURITY DEFINER capability; every
 * outbox read/publish then runs through the ordinary tenant-scoped worker.
 */
export class PlatformProbeOutboxWorker {
  private timer:NodeJS.Timeout|null=null;
  private running=false;
  private stopped=false;
  private readonly control:string;
  constructor(private readonly pool:pg.Pool,private readonly boss:BossClient,private readonly options:PlatformProbeOutboxOptions={}){
    this.control=quotedSchema(options.controlSchema||process.env.PLATFORM_CONTROL_SCHEMA||'platform_control');
  }

  async processBatch():Promise<number>{
    const maxTenants=Math.max(1,Math.min(200,this.options.maxTenantsPerScan||100));
    // The function ignores tenant context; withTenant supplies app_rw so only
    // its narrowly granted EXECUTE permission is needed by this dispatcher.
    const result=await withTenant(this.pool,'platform_probe_dispatcher',client=>client.query(
      `SELECT ${this.control}.platform_tenants_with_pending_ai_probes($1) AS tenant_ids`,[maxTenants]));
    const ids=result.rows[0]?.tenant_ids||[];
    let processed=0;
    for(const tenantId of ids){
      if(typeof tenantId!=='string'||!tenantId)continue;
      processed+=await new OutboxWorker(this.pool,this.boss,{tenantId,eventTypes:['platform_ai_connection_probe'],
        queuePrefix:this.options.queuePrefix,batchSize:this.options.batchSize||20}).processBatch();
    }
    return processed;
  }

  start():void{
    if(this.running)return;this.running=true;this.stopped=false;
    const interval=Math.max(250,Math.min(30_000,this.options.pollIntervalMs||3_000));
    const poll=async()=>{
      if(this.stopped)return;
      try{await this.processBatch();}catch(error:any){
        const code=typeof error?.code==='string'&&/^[A-Z0-9_]{1,80}$/.test(error.code)?error.code:'WORKER_ERROR';
        console.error('[platform-probe-worker] Falló el despacho de probes:',code);
      }
      finally{if(!this.stopped)this.timer=setTimeout(poll,interval);}
    };
    this.timer=setTimeout(poll,100);
  }

  stop():void{this.stopped=true;this.running=false;if(this.timer)clearTimeout(this.timer);this.timer=null;}
}
