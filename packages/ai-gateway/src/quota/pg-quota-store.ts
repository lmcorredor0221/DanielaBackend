import {
  type TenantQuotaConfig,
  type TenantQuotaUsage,
  type QuotaReservationResult,
  type QuotaStore,
  type QuotaPurpose,
  getPeriodYm,
  getDateBogota,
  hasCompletePurposeAllocation
} from './quota-types.js';

export interface DbQueryable {
  query(sql: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number }>;
  transaction?<T>(fn:(client:DbQueryable)=>Promise<T>):Promise<T>;
  connect?():Promise<DbQueryable & {release?:()=>void}>;
  release?():void;
}

export class PgQuotaStore implements QuotaStore {
  constructor(private readonly db: DbQueryable) {}

  private async atomic<T>(tenantId:string,fn:(db:DbQueryable)=>Promise<T>):Promise<T>{
    if(this.db.transaction)return this.db.transaction(fn);
    if(this.db.connect){
      const client=await this.db.connect();
      try{await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true),set_config('app.current_tenant_id',$1,true)",[tenantId]);
        const result=await fn(client);await client.query('COMMIT');return result;
      }catch(error){try{await client.query('ROLLBACK')}catch{}throw error}finally{client.release?.()}
    }
    throw new Error('PgQuotaStore requires a transaction-capable PostgreSQL connection; quota admission fails closed.');
  }

  private async config(db:DbQueryable,tenantId:string):Promise<TenantQuotaConfig|null>{
    const res=await db.query(`SELECT tenant_id,monthly_token_limit,COALESCE(monthly_budget_usd,100.00) AS monthly_budget_usd,
      alert_threshold_pct,COALESCE(daily_tokens_per_user,100000) AS daily_tokens_per_user,
      COALESCE(tokens_per_minute,50000) AS tokens_per_minute,COALESCE(purpose_quota_limits,'{}'::jsonb) AS purpose_quota_limits
      FROM tenant_ai_configs WHERE tenant_id=$1`,[tenantId]);
    if(!res.rows.length)return null;const r=res.rows[0];
    return {tenantId:r.tenant_id,monthlyTokenLimit:Number(r.monthly_token_limit),monthlyBudgetUsd:Number(r.monthly_budget_usd),
      alertThresholdPercentage:Number(r.alert_threshold_pct),dailyTokensPerUser:Number(r.daily_tokens_per_user),tokensPerMinute:Number(r.tokens_per_minute),
      purposeLimits:typeof r.purpose_quota_limits==='string'?JSON.parse(r.purpose_quota_limits):r.purpose_quota_limits||{}};
  }

  async getConfig(tenantId:string):Promise<TenantQuotaConfig|null>{return this.config(this.db,tenantId)}

  async getUsage(tenantId:string,periodYm:string):Promise<TenantQuotaUsage|null>{
    const res=await this.db.query(`SELECT period_ym,total_calls,(total_input_tokens+total_output_tokens) AS total_tokens,total_cost_usd,updated_at
      FROM ai_usage_rollups WHERE tenant_id=$1 AND period_ym=$2`,[tenantId,periodYm]);
    if(!res.rows.length)return null;const r=res.rows[0];
    return {periodYm:r.period_ym,totalCalls:Number(r.total_calls),totalTokens:Number(r.total_tokens),totalCostUsd:Number(r.total_cost_usd),lastUpdatedAt:Number(r.updated_at)};
  }

  async reserveQuota(params:{tenantId:string;userId?:string|null;reservationId?:string;estimatedTokens:number;estimatedCostUsd?:number;purpose?:QuotaPurpose;now?:number}):Promise<QuotaReservationResult>{
    return this.atomic(params.tenantId,db=>this.reserveInTransaction(db,params));
  }

  private async reserveInTransaction(db:DbQueryable,params:{tenantId:string;userId?:string|null;reservationId?:string;estimatedTokens:number;estimatedCostUsd?:number;purpose?:QuotaPurpose;now?:number}):Promise<QuotaReservationResult>{
    const now=params.now||Date.now(),cfg=await this.config(db,params.tenantId),zero={totalTokens:0,totalCostUsd:0,usagePercentage:100};
    if(!cfg)return {allowed:false,error:`Inquilino sin cuota de IA asignada: ${params.tenantId} (fail-closed).`,currentUsage:zero};
    const purpose=params.purpose||'OTHER',purposeLimit=cfg.purposeLimits?.[purpose];
    const separatePurposeBudgets=hasCompletePurposeAllocation(cfg);
    const periodYm=getPeriodYm(now),date=getDateBogota(now),minuteSlot=Math.floor(now/60000),minutePeriod=String(minuteSlot),estCost=params.estimatedCostUsd||0;
    if(cfg.monthlyBudgetUsd<=0)return {allowed:false,error:'El presupuesto mensual de IA está deshabilitado; no se admiten nuevas solicitudes pagadas.',currentUsage:zero};
    await db.query(`INSERT INTO ai_usage_rollups(tenant_id,period_ym,total_calls,total_input_tokens,total_output_tokens,total_cached_tokens,total_cost_usd,updated_at)
      VALUES($1,$2,0,0,0,0,0,$3) ON CONFLICT(tenant_id,period_ym) DO NOTHING`,[params.tenantId,periodYm,now]);
    await db.query('SELECT 1 FROM ai_usage_rollups WHERE tenant_id=$1 AND period_ym=$2 FOR UPDATE',[params.tenantId,periodYm]);
    if(params.reservationId){
      const prior=await db.query('SELECT status FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id=$2 FOR UPDATE',[params.tenantId,params.reservationId]);
      if(prior.rows.length)return {allowed:false,error:`La operación de IA ${prior.rows[0].status==='RESERVED'?'ya está en proceso':'ya fue procesada'}; recupere su resultado en vez de volver a generar.`,currentUsage:zero};
    }
    const dimensions:Array<{dimension:'USER_DAY'|'TENANT_MINUTE';key:string;period:string;limit:number}>=[
      ...(params.userId&&cfg.dailyTokensPerUser&&!separatePurposeBudgets? [{dimension:'USER_DAY' as const,key:params.userId,period:date,limit:cfg.dailyTokensPerUser}]:[]),
      ...(cfg.tokensPerMinute? [{dimension:'TENANT_MINUTE' as const,key:params.tenantId,period:minutePeriod,limit:cfg.tokensPerMinute}]:[])
    ];
    const used=new Map<string,number>();
    for(const d of dimensions){
      await db.query(`INSERT INTO ai_quota_window_usage(tenant_id,dimension,subject_key,period_key,total_tokens,updated_at)
        VALUES($1,$2,$3,$4,0,$5) ON CONFLICT(tenant_id,dimension,subject_key,period_key) DO NOTHING`,[params.tenantId,d.dimension,d.key,d.period,now]);
      const row=await db.query(`SELECT total_tokens FROM ai_quota_window_usage WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4 FOR UPDATE`,[params.tenantId,d.dimension,d.key,d.period]);
      used.set(d.dimension,Number(row.rows[0]?.total_tokens||0));
    }
    const purposeDimensions:Array<{dimension:'TENANT_MONTH'|'USER_DAY';subjectKey:string;periodKey:string;limit?:number}> = [
      {dimension:'TENANT_MONTH',subjectKey:params.tenantId,periodKey:periodYm,limit:purposeLimit?.monthlyTokenLimit},
      ...(params.userId?[{dimension:'USER_DAY' as const,subjectKey:params.userId,periodKey:date,limit:purposeLimit?.dailyTokensPerUser}]:[])
    ];
    const purposeUsage=new Map<string,{tokens:number;cost:number}>();
    for(const d of purposeDimensions){
      await db.query(`INSERT INTO ai_quota_purpose_usage(tenant_id,purpose,dimension,subject_key,period_key,total_tokens,total_cost_usd,updated_at)
        VALUES($1,$2,$3,$4,$5,0,0,$6) ON CONFLICT(tenant_id,purpose,dimension,subject_key,period_key) DO NOTHING`,
        [params.tenantId,purpose,d.dimension,d.subjectKey,d.periodKey,now]);
      const row=await db.query(`SELECT total_tokens,total_cost_usd FROM ai_quota_purpose_usage
        WHERE tenant_id=$1 AND purpose=$2 AND dimension=$3 AND subject_key=$4 AND period_key=$5 FOR UPDATE`,
        [params.tenantId,purpose,d.dimension,d.subjectKey,d.periodKey]);
      purposeUsage.set(d.dimension,{tokens:Number(row.rows[0]?.total_tokens||0),cost:Number(row.rows[0]?.total_cost_usd||0)});
    }
    // Recheck after the tenant row lock so concurrent replays cannot reserve twice.
    if(params.reservationId){
      const prior=await db.query('SELECT status FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id=$2 FOR UPDATE',[params.tenantId,params.reservationId]);
      if(prior.rows.length)return {allowed:false,error:'La operación de IA ya fue reservada; recupere su resultado.',currentUsage:zero};
    }
    const rollup=(await db.query('SELECT total_input_tokens+total_output_tokens AS tokens,total_cost_usd FROM ai_usage_rollups WHERE tenant_id=$1 AND period_ym=$2',[params.tenantId,periodYm])).rows[0];
    const monthlyTokens=Number(rollup?.tokens||0),monthlyCost=Number(rollup?.total_cost_usd||0);
    if(monthlyTokens+params.estimatedTokens>cfg.monthlyTokenLimit)return {allowed:false,error:`Límite mensual de tokens excedido (${monthlyTokens} / ${cfg.monthlyTokenLimit}).`,currentUsage:{totalTokens:monthlyTokens,totalCostUsd:monthlyCost,usagePercentage:monthlyTokens/cfg.monthlyTokenLimit*100}};
    if(monthlyCost+estCost>cfg.monthlyBudgetUsd)return {allowed:false,error:`Presupuesto mensual de IA excedido (USD $${monthlyCost.toFixed(2)} / $${cfg.monthlyBudgetUsd.toFixed(2)}).`,currentUsage:{totalTokens:monthlyTokens,totalCostUsd:monthlyCost,usagePercentage:monthlyCost/cfg.monthlyBudgetUsd*100}};
    for(const d of dimensions){const value=used.get(d.dimension)||0;if(d.limit>0&&value+params.estimatedTokens>d.limit){const label=d.dimension==='USER_DAY'?'diario por estudiante':'de generación por minuto';return {allowed:false,error:`Límite ${label} excedido (${value} / ${d.limit} tokens).`,currentUsage:{totalTokens:value,totalCostUsd:monthlyCost,usagePercentage:100}}}}
    if(purposeLimit){
      const monthUsage=purposeUsage.get('TENANT_MONTH')||{tokens:0,cost:0};
      if(purposeLimit.monthlyTokenLimit&&monthUsage.tokens+params.estimatedTokens>purposeLimit.monthlyTokenLimit)return {allowed:false,error:`Se alcanzó el límite mensual de ${purposeLabel(purpose)} (${monthUsage.tokens} / ${purposeLimit.monthlyTokenLimit} tokens).`,currentUsage:{totalTokens:monthUsage.tokens,totalCostUsd:monthUsage.cost,usagePercentage:100}};
      if(purposeLimit.monthlyBudgetUsd&&monthUsage.cost+estCost>purposeLimit.monthlyBudgetUsd)return {allowed:false,error:`Se alcanzó el presupuesto mensual de ${purposeLabel(purpose)} (USD $${monthUsage.cost.toFixed(2)} / $${purposeLimit.monthlyBudgetUsd.toFixed(2)}).`,currentUsage:{totalTokens:monthUsage.tokens,totalCostUsd:monthUsage.cost,usagePercentage:100}};
      const daily=purposeUsage.get('USER_DAY');
      if(daily&&purposeLimit.dailyTokensPerUser&&daily.tokens+params.estimatedTokens>purposeLimit.dailyTokensPerUser)return {allowed:false,error:`Se alcanzó el límite diario de ${purposeLabel(purpose)} para este estudiante (${daily.tokens} / ${purposeLimit.dailyTokensPerUser} tokens).`,currentUsage:{totalTokens:daily.tokens,totalCostUsd:monthUsage.cost,usagePercentage:100}};
    }
    await db.query(`UPDATE ai_usage_rollups SET total_calls=total_calls+1,total_input_tokens=total_input_tokens+$3,total_cost_usd=total_cost_usd+$4,updated_at=$5 WHERE tenant_id=$1 AND period_ym=$2`,[params.tenantId,periodYm,params.estimatedTokens,estCost,now]);
    for(const d of dimensions)await db.query(`UPDATE ai_quota_window_usage SET total_tokens=total_tokens+$5,updated_at=$6 WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4`,[params.tenantId,d.dimension,d.key,d.period,params.estimatedTokens,now]);
    for(const d of purposeDimensions)await db.query(`UPDATE ai_quota_purpose_usage SET total_tokens=total_tokens+$6,
      total_cost_usd=total_cost_usd+$7,updated_at=$8 WHERE tenant_id=$1 AND purpose=$2 AND dimension=$3 AND subject_key=$4 AND period_key=$5`,
      [params.tenantId,purpose,d.dimension,d.subjectKey,d.periodKey,params.estimatedTokens,d.dimension==='TENANT_MONTH'?estCost:0,now]);
    if(params.reservationId)await db.query(`INSERT INTO ai_quota_reservations(tenant_id,reservation_id,user_id,period_ym,date_bogota,minute_slot,estimated_tokens,estimated_cost_usd,quota_purpose,uses_global_user_day,status,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'RESERVED',$11,$11)`,[params.tenantId,params.reservationId,params.userId||null,periodYm,params.userId?date:null,minuteSlot,params.estimatedTokens,estCost,purpose,!separatePurposeBudgets,now]);
    const totalTokens=monthlyTokens+params.estimatedTokens,totalCostUsd=monthlyCost+estCost,tokenRatio=totalTokens/cfg.monthlyTokenLimit*100,costRatio=cfg.monthlyBudgetUsd>0?totalCostUsd/cfg.monthlyBudgetUsd*100:0,maxRatio=Math.max(tokenRatio,costRatio);
    return {allowed:true,warning:maxRatio>=cfg.alertThresholdPercentage?`Consumo de IA al ${maxRatio.toFixed(1)}% de la cuota mensual en ${periodYm}.`:undefined,currentUsage:{totalTokens,totalCostUsd,usagePercentage:maxRatio}};
  }

  async commitUsage(params:{tenantId:string;userId?:string|null;reservationId?:string;estimatedTokens?:number;estimatedCostUsd?:number;inputTokens:number;outputTokens:number;cachedTokens?:number;costUsd:number;usageUnknown?:boolean;now?:number}):Promise<void>{
    return this.atomic(params.tenantId,async db=>{
      const now=params.now||Date.now();
      if(params.reservationId){
        const found=await db.query('SELECT * FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id=$2 FOR UPDATE',[params.tenantId,params.reservationId]);
        const r=found.rows[0];if(!r||r.status!=='RESERVED')return;
        const delta=params.inputTokens+params.outputTokens-Number(r.estimated_tokens),costDelta=(params.costUsd||0)-Number(r.estimated_cost_usd);
        await db.query(`UPDATE ai_usage_rollups SET total_input_tokens=GREATEST(0,total_input_tokens+$3),total_output_tokens=GREATEST(0,total_output_tokens+$4),total_cached_tokens=GREATEST(0,total_cached_tokens+$5),total_cost_usd=GREATEST(0,total_cost_usd+$6),updated_at=$7 WHERE tenant_id=$1 AND period_ym=$2`,[params.tenantId,r.period_ym,params.inputTokens-Number(r.estimated_tokens),params.outputTokens,params.cachedTokens||0,costDelta,now]);
        if(delta)await db.query(`UPDATE ai_quota_window_usage SET total_tokens=GREATEST(0,total_tokens+$5),updated_at=$6 WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4`,[params.tenantId,'TENANT_MINUTE',params.tenantId,String(r.minute_slot),delta,now]);
        if(delta&&r.user_id&&r.uses_global_user_day!==false)await db.query(`UPDATE ai_quota_window_usage SET total_tokens=GREATEST(0,total_tokens+$5),updated_at=$6 WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4`,[params.tenantId,'USER_DAY',r.user_id,r.date_bogota,delta,now]);
        await this.reconcilePurposeUsage(db,r,delta,costDelta,now);
        await db.query(`UPDATE ai_quota_reservations SET status=$3,updated_at=$4 WHERE tenant_id=$1 AND reservation_id=$2`,[params.tenantId,params.reservationId,params.usageUnknown?'UNKNOWN':'COMMITTED',now]);return;
      }
      const periodYm=getPeriodYm(now),estTokens=params.estimatedTokens||0,estCost=params.estimatedCostUsd||0;
      await db.query(`UPDATE ai_usage_rollups SET total_input_tokens=GREATEST(0,total_input_tokens+$3),total_output_tokens=GREATEST(0,total_output_tokens+$4),total_cached_tokens=GREATEST(0,total_cached_tokens+$5),total_cost_usd=GREATEST(0,total_cost_usd+$6),updated_at=$7 WHERE tenant_id=$1 AND period_ym=$2`,[params.tenantId,periodYm,params.inputTokens-estTokens,params.outputTokens,params.cachedTokens||0,(params.costUsd||0)-estCost,now]);
    });
  }

  async releaseQuota(params:{tenantId:string;userId?:string|null;reservationId?:string;estimatedTokens:number;estimatedCostUsd?:number;now?:number}):Promise<void>{
    return this.atomic(params.tenantId,async db=>{
      const now=params.now||Date.now();
      if(params.reservationId){
        const found=await db.query('SELECT * FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id=$2 FOR UPDATE',[params.tenantId,params.reservationId]);const r=found.rows[0];
        if(!r||r.status!=='RESERVED')return;
        await db.query(`UPDATE ai_usage_rollups SET total_calls=GREATEST(0,total_calls-1),total_input_tokens=GREATEST(0,total_input_tokens-$3),total_cost_usd=GREATEST(0,total_cost_usd-$4),updated_at=$5 WHERE tenant_id=$1 AND period_ym=$2`,[params.tenantId,r.period_ym,r.estimated_tokens,r.estimated_cost_usd,now]);
        await db.query(`UPDATE ai_quota_window_usage SET total_tokens=GREATEST(0,total_tokens-$5),updated_at=$6 WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4`,[params.tenantId,'TENANT_MINUTE',params.tenantId,String(r.minute_slot),r.estimated_tokens,now]);
        if(r.user_id&&r.uses_global_user_day!==false)await db.query(`UPDATE ai_quota_window_usage SET total_tokens=GREATEST(0,total_tokens-$5),updated_at=$6 WHERE tenant_id=$1 AND dimension=$2 AND subject_key=$3 AND period_key=$4`,[params.tenantId,'USER_DAY',r.user_id,r.date_bogota,r.estimated_tokens,now]);
        await this.reconcilePurposeUsage(db,r,-Number(r.estimated_tokens),-Number(r.estimated_cost_usd),now);
        await db.query(`UPDATE ai_quota_reservations SET status='RELEASED',updated_at=$3 WHERE tenant_id=$1 AND reservation_id=$2`,[params.tenantId,params.reservationId,now]);return;
      }
      await db.query(`UPDATE ai_usage_rollups SET total_calls=GREATEST(0,total_calls-1),total_input_tokens=GREATEST(0,total_input_tokens-$3),total_cost_usd=GREATEST(0,total_cost_usd-$4),updated_at=$5 WHERE tenant_id=$1 AND period_ym=$2`,[params.tenantId,getPeriodYm(now),params.estimatedTokens,params.estimatedCostUsd||0,now]);
    });
  }

  private async reconcilePurposeUsage(db:DbQueryable,reservation:any,tokenDelta:number,costDelta:number,now:number){
    const purpose=reservation.quota_purpose as QuotaPurpose|undefined;if(!purpose)return;
    await db.query(`UPDATE ai_quota_purpose_usage SET total_tokens=GREATEST(0,total_tokens+$5),
      total_cost_usd=GREATEST(0,total_cost_usd+$6),updated_at=$7
      WHERE tenant_id=$1 AND purpose=$2 AND dimension='TENANT_MONTH' AND subject_key=$3 AND period_key=$4`,
      [reservation.tenant_id,purpose,reservation.tenant_id,reservation.period_ym,tokenDelta,costDelta,now]);
    if(reservation.user_id&&reservation.date_bogota)await db.query(`UPDATE ai_quota_purpose_usage SET total_tokens=GREATEST(0,total_tokens+$5),updated_at=$6
      WHERE tenant_id=$1 AND purpose=$2 AND dimension='USER_DAY' AND subject_key=$3 AND period_key=$4`,
      [reservation.tenant_id,purpose,reservation.user_id,reservation.date_bogota,tokenDelta,now]);
  }
}

function purposeLabel(purpose:QuotaPurpose):string{
  return ({TUTOR_OPEN:'tutor abierto',WORKSHOP_EVALUATION:'evaluación de talleres',AUTHORING:'autoría',TEACHER_TESTING:'pruebas docentes',OTHER:'otros flujos'})[purpose];
}
