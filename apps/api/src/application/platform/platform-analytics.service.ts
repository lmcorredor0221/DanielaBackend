import { randomUUID } from 'node:crypto';
import type { PlatformAnalyticsExportQueryInput, PlatformAnalyticsFilters, PlatformInstitutionComparisonInput } from '@plataforma/contracts';
import { classifyAiUsageDimensions, AI_USAGE_DIMENSIONS_VERSION } from '@plataforma/domain';
import type { PgPlatformAnalyticsRepository } from '../../infrastructure/pg/platform-analytics.repo.js';
import { platformAnalyticsCallsCsv } from './analytics-export.js';

type InputFilters=Partial<PlatformAnalyticsFilters> & Pick<PlatformAnalyticsFilters,'groupBy'|'limit'>;
const DAY_MS=24*60*60*1000;
const n=(value:unknown):number=>value==null?0:Number(value);
const nullable=(value:unknown):number|null=>value==null?null:Number(value);

export class PlatformAnalyticsService {
  constructor(private readonly repository:PgPlatformAnalyticsRepository){}

  private normalize(input:InputFilters):PlatformAnalyticsFilters {
    const to=input.to??Date.now(),from=input.from??to-30*DAY_MS,timezone=input.timezone||'America/Bogota';
    if(!Number.isSafeInteger(from)||!Number.isSafeInteger(to)||from<=0||to<=from||to-from>366*DAY_MS)
      throw Object.assign(new Error('Rango analítico inválido.'),{code:'PLATFORM_ANALYTICS_FILTER_INVALID'});
    try{new Intl.DateTimeFormat('en',{timeZone:timezone});}
    catch{throw Object.assign(new Error('Zona horaria no válida.'),{code:'PLATFORM_ANALYTICS_TIMEZONE_INVALID'});}
    return {...input,from,to,timezone,includeSimulated:input.includeSimulated??false};
  }

  private metadata(filters:PlatformAnalyticsFilters,result:Record<string,any>){
    if(result.status==='TENANT_NOT_FOUND') throw Object.assign(new Error('No existe la institución indicada.'),{code:'TENANT_NOT_FOUND'});
    if(result.status!=='OK') throw Object.assign(new Error('La consulta analítica no está disponible.'),{code:'PLATFORM_ANALYTICS_UNAVAILABLE'});
    const generatedAt=n(result.generatedAt)||Date.now();
    const {groupBy,limit,...publicFilters}=filters;
    const summary=result.summary||{};
    return {filters:publicFilters,generatedAt,asOf:generatedAt,timezone:filters.timezone,
      quality:{classificationVersion:AI_USAGE_DIMENSIONS_VERSION,costBasis:'ESTIMATED_USD' as const,
        simulatedIncluded:filters.includeSimulated,truncated:Boolean(result.truncated),
        callsWithUnknownTokens:n(summary.callsWithUnknownTokens),callsWithUnknownCost:n(summary.callsWithUnknownCost)}};
  }

  async summary(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const result=await this.repository.read(actorId,'SUMMARY',filters);
    const metadata=this.metadata(filters,result);
    const groups=(result.rows||[]).map((row:any)=>{
      const usage=classifyAiUsageDimensions({workflowType:row.workflow_type,taskType:row.task_type,stage:row.usage_stage});
      return {tenantId:row.tenant_id,tenantName:row.tenant_name,provider:row.provider,model:row.model,feature:usage.feature,
        classification:usage.classification,classificationBasis:usage.basis,callStatus:row.call_status,usageSource:row.usage_source,
        simulated:Boolean(row.simulated),calls:n(row.calls),inputTokens:nullable(row.input_tokens),knownInputCalls:n(row.known_input_calls),
        outputTokens:nullable(row.output_tokens),knownOutputCalls:n(row.known_output_calls),estimatedCostUsd:nullable(row.estimated_cost_usd),
        knownCostCalls:n(row.known_cost_calls)};
    });
    const totals=result.summary||{};
    return {success:true,...metadata,summary:{calls:n(totals.calls),inputTokens:nullable(totals.inputTokens),knownInputCalls:n(totals.knownInputCalls),
      outputTokens:nullable(totals.outputTokens),knownOutputCalls:n(totals.knownOutputCalls),cachedTokens:nullable(totals.cachedTokens),
      knownCachedCalls:n(totals.knownCachedCalls),estimatedCostUsd:nullable(totals.estimatedCostUsd),knownCostCalls:n(totals.knownCostCalls),
      callsWithUnknownTokens:n(totals.callsWithUnknownTokens),callsWithUnknownCost:n(totals.callsWithUnknownCost),
      averageLatencyMs:nullable(totals.averageLatencyMs),providerAttempts:n(totals.providerAttempts),simulatedCalls:n(totals.simulatedCalls)},groups};
  }

  async overview(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const [usage,licenses]=await Promise.all([this.summary(actorId,filters),this.licenseUsage(actorId,filters)]);
    return {...usage,licenses:licenses.periods,licenseTotals:licenses.totals};
  }

  async timeseries(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const result=await this.repository.read(actorId,'TIMESERIES',filters);
    const metadata=this.metadata(filters,result);
    const rows=(result.rows||[]).map((row:any)=>({day:row.day,feature:row.feature,calls:n(row.calls),
      inputTokens:nullable(row.input_tokens),knownInputCalls:n(row.known_input_calls),outputTokens:nullable(row.output_tokens),
      knownOutputCalls:n(row.known_output_calls),estimatedCostUsd:nullable(row.estimated_cost_usd),knownCostCalls:n(row.known_cost_calls)}));
    const qualitySummary=await this.summary(actorId,filters);
    return {success:true,...metadata,quality:{...metadata.quality,callsWithUnknownTokens:qualitySummary.summary.callsWithUnknownTokens,
      callsWithUnknownCost:qualitySummary.summary.callsWithUnknownCost},series:rows};
  }

  async breakdown(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const result=await this.repository.read(actorId,'BREAKDOWN',filters);
    const metadata=this.metadata(filters,result);
    const rows=(result.rows||[]).map((row:any)=>({key:row.dimension_key,label:row.tenant_name||row.dimension_key,
      ...(filters.groupBy==='FEATURE'?{feature:row.dimension_key as any}:{}),calls:n(row.calls),inputTokens:nullable(row.input_tokens),
      knownInputCalls:n(row.known_input_calls),outputTokens:nullable(row.output_tokens),knownOutputCalls:n(row.known_output_calls),
      estimatedCostUsd:nullable(row.estimated_cost_usd),knownCostCalls:n(row.known_cost_calls)}));
    const qualitySummary=await this.summary(actorId,filters);
    return {success:true,...metadata,quality:{...metadata.quality,callsWithUnknownTokens:qualitySummary.summary.callsWithUnknownTokens,
      callsWithUnknownCost:qualitySummary.summary.callsWithUnknownCost},groupBy:filters.groupBy,breakdown:rows};
  }

  async calls(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const result=await this.repository.read(actorId,'CALLS',filters);
    const metadata=this.metadata(filters,result);
    const qualitySummary=await this.summary(actorId,filters);
    const calls=(result.rows||[]).map((row:any)=>({id:row.call_id,tenantId:row.tenant_id,tenantName:row.tenant_name,provider:row.provider,model:row.model,
      workflowType:row.workflow_type,taskType:row.task_type,stage:row.stage,usageSource:row.usage_source,callStatus:row.call_status,
      inputTokens:nullable(row.input_tokens),outputTokens:nullable(row.output_tokens),cachedTokens:nullable(row.cached_tokens),
      estimatedCostUsd:nullable(row.estimated_cost_usd),latencyMs:nullable(row.latency_ms),attemptCount:n(row.attempt_count),
      simulated:Boolean(row.simulated),createdAt:n(row.created_at),feature:row.feature}));
    return {success:true,...metadata,quality:{...metadata.quality,callsWithUnknownTokens:qualitySummary.summary.callsWithUnknownTokens,
      callsWithUnknownCost:qualitySummary.summary.callsWithUnknownCost},calls};
  }

  async exportCalls(actorId:string,input:PlatformAnalyticsExportQueryInput,isCancelled:()=>boolean=()=>false){
    const filters=this.normalize({...input,groupBy:'TENANT',limit:100});
    const operationId=`aexp_${randomUUID().replaceAll('-','')}`;
    const auditId=`paud_${randomUUID().replaceAll('-','')}`;
    const auditFilters={tenantId:filters.tenantId??null,from:filters.from,to:filters.to,timezone:filters.timezone,
      provider:filters.provider??null,model:filters.model??null,feature:filters.feature??null,includeSimulated:filters.includeSimulated};
    const audit=async(outcome:'SUCCESS'|'FAILED',metadata:Record<string,unknown>,reason?:string)=>
      this.repository.recordExportAudit({id:auditId,actorId,tenantId:filters.tenantId,outcome,reason,correlationId:operationId,
        metadata:{...metadata,filters:auditFilters},createdAt:Date.now()});
    try{
      const result=await this.repository.exportCalls(actorId,filters,isCancelled);
      if(result.status==='TENANT_NOT_FOUND')throw Object.assign(new Error('No existe la institución indicada.'),{code:'TENANT_NOT_FOUND'});
      if(result.status==='TOO_MANY_ROWS')throw Object.assign(new Error('El filtro supera el límite de 10.000 llamadas. Acota el período o la institución y vuelve a exportar.'),
        {code:'PLATFORM_EXPORT_TOO_LARGE',exportCount:Number(result.count),asOf:Number(result.asOf)});
      if(result.status!=='OK')throw Object.assign(new Error('La exportación no está disponible.'),{code:'PLATFORM_ANALYTICS_UNAVAILABLE'});
      if(isCancelled())throw Object.assign(new Error('La descarga fue cancelada.'),{code:'PLATFORM_EXPORT_CANCELLED'});
      const csv=platformAnalyticsCallsCsv(result.rows||[]);
      const asOf=Number(result.asOf)||Date.now();
      const fileDate=new Date(asOf).toISOString().slice(0,10);
      await audit('SUCCESS',{rows:Number(result.count),asOf,limit:10_000,cursor:'created_at,tenant_id,id',snapshot:'REPEATABLE_READ'});
      return {csv,fileName:`daniela-consumo-ia-${fileDate}.csv`,rows:Number(result.count),asOf,filters:auditFilters};
    }catch(error:any){
      if(error?.code!=='TENANT_NOT_FOUND'){
        await audit('FAILED',{rows:0,matchedRows:Number(error?.exportCount)||null,asOf:Number(error?.asOf)||null,
          limit:10_000,cursor:'created_at,tenant_id,id',snapshot:'REPEATABLE_READ'},
          String(error?.code||'EXPORT_FAILED').slice(0,120)).catch(()=>{});
      }
      throw error;
    }
  }

  async licenseUsage(actorId:string,input:InputFilters){
    const filters=this.normalize(input);
    const result=await this.repository.read(actorId,'LICENSES',filters);
    const metadata=this.metadata(filters,result);
    const periods=(result.rows||[]).map((row:any)=>({tenantId:row.tenant_id,tenantName:row.tenant_name,periodId:row.period_id,periodName:row.period_name,
      status:row.status,startAt:n(row.start_at),endAt:n(row.end_at),capacity:n(row.capacity),used:n(row.used),available:n(row.available),
      overage:n(row.overage),utilizationPct:nullable(row.utilization_pct),documentedCosts:Array.isArray(row.documented_costs)?row.documented_costs.map((cost:any)=>({
        currency:cost.currency,category:cost.category,amount:n(cost.amount)})):[]}));
    const totals=periods.reduce((acc:any,p:any)=>{acc.contracted+=p.capacity;acc.used+=p.used;acc.available+=p.available;acc.overage+=p.overage;return acc;},
      {contracted:0,used:0,available:0,overage:0});
    totals.utilizationPct=totals.contracted?Math.round(totals.used*10000/totals.contracted)/100:null;
    return {success:true,...metadata,periods,totals};
  }

  async compareInstitutions(actorId:string,input:PlatformInstitutionComparisonInput){
    const result=await this.repository.compare(actorId,input);
    if(result.status==='PAIR_NOT_FOUND')throw Object.assign(new Error('Una institución o período ya no está disponible para comparar.'),{code:'COMPARISON_PAIR_NOT_FOUND'});
    if(result.status!=='OK')throw Object.assign(new Error('La comparación no está disponible.'),{code:'PLATFORM_COMPARISON_UNAVAILABLE'});
    const generatedAt=n(result.generatedAt);
    const pairs:any[]=(result.pairs||[]).map((row:any)=>{
      const active=n(row.adoption?.activeStudents);
      const documentedCosts=(row.documentedCosts||[]).map((cost:any)=>({currency:String(cost.currency||'').trim(),category:cost.category,
        amount:n(cost.amount),entries:n(cost.entries),partialEntries:n(cost.partialEntries),costPerActive:active?Math.round(n(cost.amount)/active*10000)/10000:null}));
      return {tenantId:row.tenantId,tenantName:row.tenantName,periodId:row.periodId,periodName:row.periodName,status:row.status,
        dates:{startAt:n(row.startAt),endAt:n(row.endAt)},window:{from:n(row.windowFrom),to:n(row.windowTo),days:n(row.windowDays),noOverlap:Boolean(row.noOverlap)},
        license:{capacity:n(row.capacity),used:n(row.used),available:n(row.available),overage:n(row.overage),utilizationPct:nullable(row.utilizationPct)},
        adoption:{activeStudents:active,workshopActiveStudents:n(row.adoption?.workshopActiveStudents),tutorActiveStudents:n(row.adoption?.tutorActiveStudents),
          workshopTutorIntersection:n(row.adoption?.workshopTutorIntersection),workshopResources:n(row.adoption?.workshopResources),
          tutorResources:n(row.adoption?.tutorResources),interactions:n(row.adoption?.interactions)},
        ai:{calls:n(row.ai?.calls),inputTokens:nullable(row.ai?.inputTokens),knownInputCalls:n(row.ai?.knownInputCalls),
          outputTokens:nullable(row.ai?.outputTokens),knownOutputCalls:n(row.ai?.knownOutputCalls),estimatedCostUsd:nullable(row.ai?.estimatedCostUsd),
          knownCostCalls:n(row.ai?.knownCostCalls),unknownTokenCalls:n(row.ai?.unknownTokenCalls),unknownCostCalls:n(row.ai?.unknownCostCalls),
          costPerActiveUsd:active&&row.ai?.estimatedCostUsd!=null?Math.round(n(row.ai.estimatedCostUsd)/active*10000)/10000:null},
        documentedCosts,reconciledAiCosts:(row.reconciledAiCosts||[]).map((cost:any)=>({currency:String(cost.currency||'').trim(),amount:n(cost.amount),entries:n(cost.entries),partialEntries:n(cost.partialEntries)})),
        coverage:{sourceCoverage:'NOT_CERTIFIED',receipts:n(row.coverage?.receipts),partialCostEntries:n(row.coverage?.partialCostEntries)}};
    });
    const studentPeriods=pairs.reduce((sum:number,row:any)=>sum+row.adoption.activeStudents,0);
    const totals={studentPeriods,contracted:pairs.reduce((sum:number,row:any)=>sum+row.license.capacity,0),used:pairs.reduce((sum:number,row:any)=>sum+row.license.used,0),
      available:pairs.reduce((sum:number,row:any)=>sum+row.license.available,0),overage:pairs.reduce((sum:number,row:any)=>sum+row.license.overage,0),
      utilizationPct:null as number|null,inputTokens:null as number|null,outputTokens:null as number|null,estimatedCostUsd:null as number|null,
      costPerActiveUsd:null as number|null,documentedCosts:[] as Array<{currency:string;amount:number;costPerActive:number|null}>};
    if(totals.contracted)totals.utilizationPct=Math.round(totals.used*10000/totals.contracted)/100;
    const knownInput=pairs.filter((row:any)=>row.ai.inputTokens!==null),knownOutput=pairs.filter((row:any)=>row.ai.outputTokens!==null),knownAiCost=pairs.filter((row:any)=>row.ai.estimatedCostUsd!==null);
    if(knownInput.length)totals.inputTokens=knownInput.reduce((sum:number,row:any)=>sum+Number(row.ai.inputTokens),0);
    if(knownOutput.length)totals.outputTokens=knownOutput.reduce((sum:number,row:any)=>sum+Number(row.ai.outputTokens),0);
    if(knownAiCost.length){totals.estimatedCostUsd=knownAiCost.reduce((sum:number,row:any)=>sum+Number(row.ai.estimatedCostUsd),0);if(studentPeriods)totals.costPerActiveUsd=Math.round(Number(totals.estimatedCostUsd)/studentPeriods*10000)/10000;}
    const currencies=new Map<string,number>();
    for(const row of pairs)for(const cost of row.documentedCosts)currencies.set(cost.currency,(currencies.get(cost.currency)||0)+cost.amount);
    totals.documentedCosts=[...currencies].sort(([a],[b])=>a.localeCompare(b)).map(([currency,amount])=>({currency,amount,costPerActive:studentPeriods?Math.round(amount/studentPeriods*10000)/10000:null}));
    return {success:true,generatedAt,asOf:generatedAt,mode:input.mode,filters:{from:input.from??null,to:input.to??null,firstDays:input.firstDays??null,
      provider:input.provider??null,model:input.model??null,feature:input.feature??null,includeSimulated:input.includeSimulated},
      methodology:{licenseUsage:'Periodo completo al corte; la capacidad no se prorratea por ventana.',adoption:'Estudiantes-período con recibos aceptados dentro de la ventana.',
        costs:'Costos documentados prorrateados por duración del servicio cuando la ventana es parcial; se conserva moneda y los costos de IA conciliados se separan.',
        aiCost:'Estimación del ledger en USD; no equivale a factura ni se suma a costos conciliados.',studentPeriods:'Una misma persona en períodos distintos cuenta una vez por período.',coverage:'No existe watermark de completitud por fuente; disponibilidad de filas no garantiza cobertura completa.'},
      totals,pairs};
  }
}
