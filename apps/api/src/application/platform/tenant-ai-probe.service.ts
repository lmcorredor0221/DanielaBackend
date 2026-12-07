import crypto from 'node:crypto';
import type { PgPlatformAiProbeRepository } from '../../infrastructure/pg/platform-ai-probe.repo.js';

export class PlatformAiProbeError extends Error {
  constructor(public readonly status:number,public readonly code:string,message:string){super(message);this.name='PlatformAiProbeError';}
}

const id=(prefix:string)=>`${prefix}_${crypto.randomUUID().replaceAll('-','')}`;

/** Expose only the stable receipt contract; lease and dispatch bookkeeping stay internal. */
function publicReceipt(value:Record<string,any>):Record<string,unknown>{
  const keys=['operationId','tenantId','configVersion','status','provider','model','resultCode','message','consumption','simulated','createdAt','completedAt'];
  return Object.fromEntries(keys.filter(key=>value[key]!==undefined).map(key=>[key,value[key]]));
}

export class PlatformTenantAiProbeService {
  constructor(private readonly repository:PgPlatformAiProbeRepository){}

  async request(actorId:string,tenantId:string,expectedVersion:number,idempotencyKey:string):Promise<Record<string,any>>{
    const operationId=id('paip');
    const eventId=id('evtpaip');
    const requestHash=crypto.createHash('sha256').update(JSON.stringify({tenantId,expectedVersion})).digest('hex');
    const result=await this.repository.start({actorId,operationId,tenantId,expectedVersion,idempotencyKey,requestHash,eventId,now:Date.now()});
    switch(result.status){
      case 'TENANT_NOT_FOUND': throw new PlatformAiProbeError(404,'TENANT_NOT_FOUND','No existe la institución indicada.');
      case 'TENANT_UNAVAILABLE': throw new PlatformAiProbeError(409,'TENANT_NOT_ACTIVE','Solo se puede probar la configuración de una institución activa.');
      case 'AI_NOT_CONFIGURED': case 'AI_PROVIDER_NOT_CONFIGURED':
        throw new PlatformAiProbeError(422,'AI_PROVIDER_NOT_CONFIGURED','Guarda primero un proveedor y una credencial válidos. Esta solicitud no generó una llamada.');
      case 'VERSION_CONFLICT': throw new PlatformAiProbeError(409,'AI_CONFIG_VERSION_CONFLICT','La configuración cambió. Recárgala antes de iniciar la prueba.');
      default:return publicReceipt(result);
    }
  }

  async get(actorId:string,tenantId:string,operationId:string):Promise<Record<string,any>>{
    const result=await this.repository.get(actorId,tenantId,operationId);
    if(result.status==='NOT_FOUND') throw new PlatformAiProbeError(404,'AI_PROBE_NOT_FOUND','No se encontró esa prueba para esta institución.');
    return publicReceipt(result);
  }
}
