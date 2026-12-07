import type pg from 'pg';
import { withTenant } from '../db/tenant-context.js';
import { TutorRuntimeError } from './tutor-runtime.js';
import {
  listPrivateMathTraceSummaries,
  readPrivateMathTracePackage,
  readPrivateMathTraceReview,
  writePrivateMathTraceReview,
  type MathTraceTechnicalReview,
  type MathTraceTechnicalReviewStatus,
  type PrivateMathTraceSummary
} from '../observability/math-trace-sink.js';

export interface MathTraceReaderPrincipal {tenantId:string;userId:string;role:string}
export interface MathTracePackage {trace:any;replayInput?:unknown}
export interface MathTraceQueryPorts {
  list(tenantId:string):Promise<PrivateMathTraceSummary[]>;
  read(traceId:string):Promise<MathTracePackage|undefined>;
  readReview?(traceId:string):Promise<MathTraceTechnicalReview|undefined>;
  review?(input:Omit<MathTraceTechnicalReview,'updatedAt'>):Promise<MathTraceTechnicalReview>;
}

const defaultPorts:MathTraceQueryPorts={
  list:tenantId=>listPrivateMathTraceSummaries(tenantId),
  read:traceId=>readPrivateMathTracePackage(traceId) as Promise<MathTracePackage|undefined>,
  readReview:traceId=>readPrivateMathTraceReview(traceId),
  review:input=>writePrivateMathTraceReview(input)
};

/** Tenant/section scoped read access to private deterministic math failures. */
export class MathTraceQueryService {
  constructor(private readonly pool:pg.Pool,private readonly ports:MathTraceQueryPorts=defaultPorts){}

  private assertTeacher(principal:MathTraceReaderPrincipal) {
    if(!['admin','docente'].includes(principal.role))
      throw new TutorRuntimeError('FORBIDDEN','Sólo el docente responsable puede consultar trazas matemáticas.',403);
  }

  private async sectionSessions(principal:MathTraceReaderPrincipal,sectionId:string):Promise<Set<string>> {
    this.assertTeacher(principal);
    return withTenant(this.pool,principal.tenantId,async client=>{
      const section=(await client.query('SELECT teacher_id FROM class_sections WHERE tenant_id=$1 AND id=$2',[principal.tenantId,sectionId])).rows[0];
      if(!section|| (principal.role!=='admin'&&section.teacher_id!==principal.userId))
        throw new TutorRuntimeError('NOT_FOUND','Sección no encontrada.',404);
      const sessions=await client.query(`SELECT s.id FROM learning_sessions s
        JOIN workshop_assignments a ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
        WHERE s.tenant_id=$1 AND a.section_id=$2`,[principal.tenantId,sectionId]);
      return new Set<string>(sessions.rows.map((row:any)=>String(row.id)));
    });
  }

  async list(principal:MathTraceReaderPrincipal,sectionId:string,limit=50) {
    const sessions=await this.sectionSessions(principal,sectionId);
    if(!sessions.size) return {traces:[] as PrivateMathTraceSummary[]};
    const traces=await this.ports.list(principal.tenantId);
    const authorized=traces.filter(trace=>trace.tenantId===principal.tenantId&&sessions.has(trace.sessionId))
      .slice(0,Math.max(1,Math.min(100,Math.trunc(limit))));
    const withReview=await Promise.all(authorized.map(async trace=>({ ...trace,
      reviewStatus:(await this.ports.readReview?.(trace.traceId))?.status||'OPEN' as const
    })));
    return {traces:withReview};
  }

  async detail(principal:MathTraceReaderPrincipal,sectionId:string,traceId:string) {
    const sessions=await this.sectionSessions(principal,sectionId);
    const tracePackage=await this.ports.read(traceId);
    const trace=tracePackage?.trace;
    if(!trace||trace.binding?.tenantId!==principal.tenantId||!sessions.has(String(trace.binding?.sessionId||'')))
      throw new TutorRuntimeError('NOT_FOUND','Traza no encontrada.',404);
    return {trace,replayInput:tracePackage?.replayInput,review:await this.ports.readReview?.(traceId)||null};
  }

  async review(principal:MathTraceReaderPrincipal,sectionId:string,traceId:string,input:{status:MathTraceTechnicalReviewStatus;note?:string}) {
    const sessions=await this.sectionSessions(principal,sectionId);
    const tracePackage=await this.ports.read(traceId),trace=tracePackage?.trace;
    if(!trace||trace.binding?.tenantId!==principal.tenantId||!sessions.has(String(trace.binding?.sessionId||'')))
      throw new TutorRuntimeError('NOT_FOUND','Traza no encontrada.',404);
    if(!this.ports.review) throw new TutorRuntimeError('INTERNAL','Registro de revisión técnica no disponible.',500);
    let review:MathTraceTechnicalReview;
    try {
      review=await this.ports.review({traceId,tenantId:principal.tenantId,sessionId:String(trace.binding.sessionId),
        reviewerId:principal.userId,status:input.status,note:input.note?.trim()||null});
    } catch(error) {
      const code=error instanceof Error?error.message:'';
      if(['MATH_TRACE_REVIEW_ALREADY_CLOSED','MATH_TRACE_REVIEW_MUST_BE_REVIEWED_FIRST'].includes(code))
        throw new TutorRuntimeError('CONFLICT','La transición de revisión técnica no es válida.',409);
      throw error;
    }
    return {review};
  }
}
