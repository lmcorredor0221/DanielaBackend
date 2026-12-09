import crypto from 'node:crypto';
import type pg from 'pg';
import { withTenant } from '../../db/tenant-context.js';
import { getStudentInteractionPool } from '../../db/pool.js';
import { AcademicOfferingAccessService, type AcademicOperationAcceptanceInput } from '../academic/subject-offering-access.service.js';

export type LicensedInteractionOrigin='WORKSHOP'|'TUTOR'|'REINFORCEMENT';
export interface StudentInteractionAcceptance {
  interactionId:string;
  licensePeriodId?:string|null;
  periodResolution:'ASSIGNED'|'NO_ACTIVE_PERIOD'|'AMBIGUOUS_PERIOD';
  activationCreated:boolean;
  acceptedAt:number;
  recordedAt:number;
  replayed?:boolean;
}

function schemaName(value:string):string {
  if(!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de control de licencias inválido.');
  return `"${value}"`;
}

/**
 * Records the acceptance boundary in its own short tenant transaction before any provider call.
 * Non-student actors intentionally produce no receipt (teacher previews use a separate path).
 */
export async function recordStudentInteractionAccepted(
  pool:pg.Pool,
  actor:{tenantId:string;userId:string;role:string},
  input:{interactionId:string;origin:LicensedInteractionOrigin;resourceId:string;academicOperation?:Omit<AcademicOperationAcceptanceInput,'tenantId'|'actorId'>}
):Promise<StudentInteractionAcceptance|null> {
  if(actor.role!=='estudiante') return null;
  if(!actor.tenantId||!actor.userId||!input.interactionId||!input.resourceId) throw new Error('Interacción estudiantil incompleta.');
  const studentKey=crypto.createHash('sha256').update(`${actor.tenantId}\0${actor.userId}`).digest('hex');
  const requestHash=crypto.createHash('sha256').update(JSON.stringify({tenantId:actor.tenantId,interactionId:input.interactionId,
    studentKey,origin:input.origin,resourceId:input.resourceId})).digest('hex');
  const acceptancePool=getStudentInteractionPool(pool);
  return withTenant(acceptancePool,actor.tenantId,async client=>{
    if(input.academicOperation)await new AcademicOfferingAccessService(pool).acceptOperationInTransaction(client,{
      ...input.academicOperation,tenantId:actor.tenantId,actorId:actor.userId
    });
    const current=(await client.query('SELECT current_schema() AS name')).rows[0]?.name as string|undefined;
    const controlSchema=current==='public'?(process.env.PLATFORM_CONTROL_SCHEMA?.trim()||'platform_control'):`${current}_platform_control`;
    const control=schemaName(controlSchema);
    const result=await client.query(`SELECT ${control}.platform_record_student_interaction($1,$2,$3,$4,$5,$6,$7) AS result`,
      [actor.tenantId,actor.userId,input.interactionId,studentKey,input.origin,input.resourceId,requestHash]);
    const row=result.rows[0]?.result;
    if(!row||!['RECORDED','REPLAYED'].includes(row.status)) throw new Error('No se confirmó el recibo de interacción estudiantil.');
    return {interactionId:String(row.interactionId),licensePeriodId:row.licensePeriodId||null,
      periodResolution:row.periodResolution,activationCreated:Boolean(row.activationCreated),acceptedAt:Number(row.acceptedAt),
      recordedAt:Number(row.recordedAt),...(row.status==='REPLAYED'?{replayed:true}:{})};
  });
}
