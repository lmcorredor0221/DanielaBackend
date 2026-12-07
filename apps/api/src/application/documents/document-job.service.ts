import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import type { ExtractionWorkerInput, ExtractionWorkerResult } from './document-extractor.worker.js';


const currentDir = path.dirname(fileURLToPath(import.meta.url));

export interface DocumentJobRecord {
  id: string;
  tenantId: string;
  fileName: string;
  status: 'PENDING' | 'PROCESSING' | 'COMPLETED' | 'FAILED';
  createdAt: number;
  completedAt?: number;
  result?: ExtractionWorkerResult;
  error?: string;
}

// Registro en memoria de jobs de procesamiento de documentos
const jobsMap = new Map<string, DocumentJobRecord>();

// Every execution is isolated, including tsx development. No inline fallback.
export interface ExtractionCallbacks {
  onUnit?: (unit: import('./document-extractor.worker.js').DocumentUnit)=>Promise<void>;
  signal?: AbortSignal;
  pageTimeoutMs?: number;
  jobTimeoutMs?: number;
}
export async function executeIsolatedExtraction(input:ExtractionWorkerInput, callbacks:ExtractionCallbacks={}):Promise<ExtractionWorkerResult>{
  const compiled=path.resolve(currentDir,'document-extractor.worker.js');
  const file=fs.existsSync(compiled)?compiled:path.resolve(currentDir,'document-extractor.worker.ts');
  return new Promise(resolve=>{
    let worker:ChildProcess|undefined;let settled=false;let idle:NodeJS.Timeout;let total:NodeJS.Timeout;
    const finish=(result:ExtractionWorkerResult)=>{if(settled)return;settled=true;clearTimeout(idle);clearTimeout(total);callbacks.signal?.removeEventListener('abort',abort);worker?.kill();resolve(result);};
    const abort=()=>finish({success:false,error:'Procesamiento detenido. El avance confirmado se conserva.',errorCode:'DOCUMENT_CANCELLED'});
    const reset=()=>{clearTimeout(idle);idle=setTimeout(()=>finish({success:false,error:'La página excedió el tiempo sin progreso. Puedes reanudar desde el avance guardado.',errorCode:'WORKER_TIMEOUT'}),callbacks.pageTimeoutMs||45000);};
    if(callbacks.signal?.aborted){abort();return;}
    callbacks.signal?.addEventListener('abort',abort,{once:true});
    try{
      worker=fork(file,[],{execArgv:file.endsWith('.ts')?['--import','tsx','--max-old-space-size=256']:['--max-old-space-size=256'],env:{...process.env,DANIELA_DOCUMENT_CHILD:'1'},serialization:'advanced',stdio:['ignore','ignore','pipe','ipc'],windowsHide:true});
      // Drain native-parser diagnostics without logging document content.
      worker.stderr?.resume();
      worker.send(input);
      reset();total=setTimeout(()=>finish({success:false,error:'Se alcanzó el tiempo de procesamiento. El avance se conserva para reanudar.',errorCode:'DOCUMENT_TIME_BUDGET'}),callbacks.jobTimeoutMs||600000);
      worker.on('message',async (message:any)=>{
        if(settled)return;
        if(message?.type==='unit'){
          reset();
          try{await callbacks.onUnit?.(message.unit);if(!settled){worker!.send({ok:true});reset();}}
          catch(error:any){finish({success:false,error:error.message||'No se guardó la página.',errorCode:error.code||'DOCUMENT_PERSISTENCE_FAILED'});}
        }else finish(message);
      });
      worker.on('error',error=>finish({success:false,error:error.message,errorCode:'WORKER_ERROR'}));
      worker.on('exit',code=>finish({success:false,error:'El proceso terminó sin confirmar un resultado ('+code+').',errorCode:'WORKER_ABNORMAL_EXIT'}));
    }catch(error:any){finish({success:false,error:error.message,errorCode:'WORKER_START_FAILED'});}
  });
}

export class DocumentJobService {
  /**
   * Crea un nuevo registro de job (o reutiliza el existente si tiene contentHash determinista)
   */
  static createJob(tenantId: string, fileName: string, contentHash?: string): DocumentJobRecord {
    const id = contentHash
      ? `job_doc_${crypto.createHash('sha256').update(`${tenantId}:${contentHash}`).digest('hex').slice(0, 16)}`
      : `job_doc_${crypto.randomBytes(8).toString('hex')}`;
    const existing = jobsMap.get(id);
    if (existing && existing.status === 'COMPLETED' && existing.result?.success) {
      return existing;
    }
    if(jobsMap.size>=64){for(const [key,value] of jobsMap){if(value.status==='COMPLETED'||value.status==='FAILED')jobsMap.delete(key);if(jobsMap.size<64)break;}}
    const job: DocumentJobRecord = {
      id,
      tenantId,
      fileName,
      status: 'PROCESSING',
      createdAt: Date.now()
    };
    jobsMap.set(id, job);
    return job;
  }

  /**
   * Obtiene el estado actual de un job
   */
  static getJob(id: string): DocumentJobRecord | undefined {
    return jobsMap.get(id);
  }

  /**
   * Registra en memoria un job restaurado desde persistencia durable (document_jobs)
   */
  static hydrateJob(record: DocumentJobRecord): void {
    jobsMap.set(record.id, record);
  }

  /**
   * Ejecuta el trabajo de extracción y actualiza el estado del job
   */
  static async runExtractionJob(
    jobId: string,
    input: ExtractionWorkerInput
  ): Promise<ExtractionWorkerResult> {
    const job = jobsMap.get(jobId);
    if (!job) {
      throw new Error(`Job ${jobId} no existe`);
    }
    if (job.status === 'COMPLETED' && job.result?.success) {
      return job.result;
    }

    try {
      const result = await executeIsolatedExtraction(input,{pageTimeoutMs:input.pageTimeoutMs,jobTimeoutMs:input.jobTimeoutMs});
      job.completedAt = Date.now();
      job.result = result;

      if (result.success) {
        job.status = 'COMPLETED';
      } else {
        job.status = 'FAILED';
        job.error = result.error;
      }
      return result;
    } catch (err: any) {
      job.completedAt = Date.now();
      job.status = 'FAILED';
      job.error = err.message || 'Error desconocido';
      const failResult: ExtractionWorkerResult = {
        success: false,
        error: job.error,
        errorCode: 'JOB_EXECUTION_FAILURE'
      };
      job.result = failResult;
      return failResult;
    }
  }
}
