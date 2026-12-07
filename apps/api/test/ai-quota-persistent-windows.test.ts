import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../src/db/tenant-context.ts';
import { PgQuotaStore, QuotaGuard, QuotaExceededError } from '@plataforma/ai-gateway';

test('IA04-T04 / F0-C PostgreSQL: ventanas de cuota y reservas permanecen aisladas por tenant', {timeout:60000}, async()=>{
  await withTestDb(async pool=>{
    const tenantId='tenant_quota_windows';
    const tenantB='tenant_quota_windows_b';
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)`,
      [tenantId,'quota-windows-test','Quota windows test','quota-windows.test',Date.now()]);
    await pool.query(`INSERT INTO tenants(id,slug,name,domain,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$5)`,
      [tenantB,'quota-windows-test-b','Quota windows test B','quota-windows-b.test',Date.now()]);
    await pool.query(`INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,deepseek_model,openai_model,gemini_model,
      temperature,max_output_tokens,force_prompt_cache,monthly_token_limit,monthly_budget_usd,alert_threshold_pct,
      daily_tokens_per_user,tokens_per_minute,purpose_quota_limits,updated_at)
      VALUES('cfg_quota_windows',$1,'deepseek','deepseek-flash','gpt-4o-mini','gemini-1.5-flash',0.2,1000,TRUE,5000,5,80,1000,1200,
      '{}'::jsonb,$2)`,[tenantId,Date.now()]);
    await pool.query(`INSERT INTO tenant_ai_configs(id,tenant_id,active_provider,deepseek_model,openai_model,gemini_model,
      temperature,max_output_tokens,force_prompt_cache,monthly_token_limit,monthly_budget_usd,alert_threshold_pct,
      daily_tokens_per_user,tokens_per_minute,purpose_quota_limits,updated_at)
      VALUES('cfg_quota_windows_b',$1,'deepseek','deepseek-flash','gpt-4o-mini','gemini-1.5-flash',0.2,1000,TRUE,5000,5,80,1000,1200,
      '{}'::jsonb,$2)`,[tenantB,Date.now()]);
    const makeGuard=(id:string)=>new QuotaGuard(new PgQuotaStore({
      query:(sql,params)=>withTenant(pool,id,async client=>{const r=await client.query(sql,params);return{rows:r.rows,rowCount:r.rowCount??undefined}}),
      transaction:fn=>withTenant(pool,id,client=>fn(client))
    }));
    const guard=makeGuard(tenantId);
    const guardB=makeGuard(tenantB);
    await guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'turn_one',estimatedTokens:800,estimatedCostUsd:.2});
    await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'turn_one',estimatedTokens:800,estimatedCostUsd:.2}),QuotaExceededError);
    await guard.recordUsageAsync({tenantId,userId:'usr_student',reservationId:'turn_one',estimatedTokens:800,estimatedCostUsd:.2,inputTokens:100,outputTokens:50,costUsd:.05});
    let usage=await guard.getUsage(tenantId);
    assert.equal(usage?.totalTokens,150);
    assert.equal(usage?.totalCostUsd,.05);
    await guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'turn_two',estimatedTokens:800,estimatedCostUsd:.2});
    await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_student',reservationId:'turn_three',estimatedTokens:51,estimatedCostUsd:.02}),QuotaExceededError);
    await guard.releaseReservationAsync({tenantId,userId:'usr_student',reservationId:'turn_two',estimatedTokens:800,estimatedCostUsd:.2});
    await guard.releaseReservationAsync({tenantId,userId:'usr_student',reservationId:'turn_two',estimatedTokens:800,estimatedCostUsd:.2});
    usage=await guard.getUsage(tenantId);
    assert.equal(usage?.totalTokens,150,'Liberar dos veces no debe descontar uso confirmado');
    await guard.checkQuotaAsync({tenantId,userId:'usr_other',reservationId:'turn_four',estimatedTokens:1000,estimatedCostUsd:.2});
    await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_other',reservationId:'turn_five',estimatedTokens:201,estimatedCostUsd:.02}),QuotaExceededError);
    const rows=await withTenant(pool,tenantId,client=>client.query(`SELECT dimension,subject_key,period_key,total_tokens FROM ai_quota_window_usage ORDER BY dimension,subject_key,period_key`));
    assert.equal(rows.rows.find(r=>r.dimension==='USER_DAY'&&r.subject_key==='usr_student')?.total_tokens,'150');
    assert.equal(rows.rows.find(r=>r.dimension==='TENANT_MINUTE')?.total_tokens,'1150');

    await pool.query(`UPDATE tenant_ai_configs SET purpose_quota_limits=$2::jsonb WHERE tenant_id=$1`,[tenantId,
      JSON.stringify({
        TUTOR_OPEN:{monthlyTokenLimit:1000,monthlyBudgetUsd:1,dailyTokensPerUser:300},
        WORKSHOP_EVALUATION:{monthlyTokenLimit:2000,monthlyBudgetUsd:2,dailyTokensPerUser:600},
        AUTHORING:{monthlyTokenLimit:1000,monthlyBudgetUsd:1,dailyTokensPerUser:40},
        TEACHER_TESTING:{monthlyTokenLimit:500,monthlyBudgetUsd:.5,dailyTokensPerUser:30},
        OTHER:{monthlyTokenLimit:500,monthlyBudgetUsd:.5,dailyTokensPerUser:30}
      })]);
    const purposeNow=Date.now()+120000;
    await guard.checkQuotaAsync({tenantId,userId:'usr_purpose',reservationId:'tutor-purpose-1',estimatedTokens:300,estimatedCostUsd:.2,purpose:'TUTOR_OPEN',now:purposeNow});
    await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_purpose',reservationId:'tutor-purpose-2',estimatedTokens:1,estimatedCostUsd:.02,purpose:'TUTOR_OPEN',now:purposeNow}),QuotaExceededError);
    await guard.checkQuotaAsync({tenantId,userId:'usr_purpose',reservationId:'evaluation-purpose-1',estimatedTokens:600,estimatedCostUsd:.2,purpose:'WORKSHOP_EVALUATION',now:purposeNow});
    await assert.rejects(()=>guard.checkQuotaAsync({tenantId,userId:'usr_purpose',reservationId:'evaluation-purpose-2',estimatedTokens:1,estimatedCostUsd:.02,purpose:'WORKSHOP_EVALUATION',now:purposeNow}),/límite diario de evaluación de talleres/i);
    const purposeRows=await withTenant(pool,tenantId,client=>client.query(`SELECT purpose,dimension,subject_key,total_tokens,total_cost_usd
      FROM ai_quota_purpose_usage WHERE tenant_id=$1 AND subject_key IN ($2,$3) ORDER BY purpose,dimension`,[tenantId,tenantId,'usr_purpose']));
    assert.equal(purposeRows.rows.find(r=>r.purpose==='TUTOR_OPEN'&&r.dimension==='TENANT_MONTH')?.total_tokens,'300');
    assert.equal(purposeRows.rows.find(r=>r.purpose==='WORKSHOP_EVALUATION'&&r.dimension==='TENANT_MONTH')?.total_tokens,'600');
    await guard.recordUsageAsync({tenantId,userId:'usr_purpose',reservationId:'tutor-purpose-1',estimatedTokens:300,estimatedCostUsd:.2,inputTokens:200,outputTokens:50,costUsd:.08,now:purposeNow+1000});
    await guard.releaseReservationAsync({tenantId,userId:'usr_purpose',reservationId:'evaluation-purpose-1',estimatedTokens:600,estimatedCostUsd:.2,now:purposeNow+2000});
    const reconciled=await withTenant(pool,tenantId,client=>client.query(`SELECT purpose,dimension,total_tokens,total_cost_usd
      FROM ai_quota_purpose_usage WHERE tenant_id=$1 AND subject_key=$1 AND dimension='TENANT_MONTH' ORDER BY purpose`,[tenantId]));
    assert.equal(reconciled.rows.find(r=>r.purpose==='TUTOR_OPEN')?.total_tokens,'250');
    assert.equal(Number(reconciled.rows.find(r=>r.purpose==='TUTOR_OPEN')?.total_cost_usd),.08);
    assert.equal(reconciled.rows.find(r=>r.purpose==='WORKSHOP_EVALUATION')?.total_tokens,'0');

    // Same student/reservation identifiers in tenant B must use independent rows and counters.
    const usageABeforeBActivity=await guard.getUsage(tenantId);
    await guardB.checkQuotaAsync({tenantId:tenantB,userId:'usr_student',reservationId:'turn_one',estimatedTokens:700,estimatedCostUsd:.2});
    await guardB.recordUsageAsync({tenantId:tenantB,userId:'usr_student',reservationId:'turn_one',estimatedTokens:700,estimatedCostUsd:.2,inputTokens:20,outputTokens:10,costUsd:.03});
    assert.equal((await guard.getUsage(tenantId))?.totalTokens,usageABeforeBActivity?.totalTokens,
      'la actividad de B no altera el uso mensual previamente registrado de A');
    assert.equal((await guardB.getUsage(tenantB))?.totalTokens,30,'B registra únicamente su propio consumo');
    const reservationA=await withTenant(pool,tenantId,client=>client.query(`SELECT status FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id='turn_one'`,[tenantId]));
    const reservationB=await withTenant(pool,tenantB,client=>client.query(`SELECT status FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id='turn_one'`,[tenantB]));
    assert.deepEqual(reservationA.rows.map(row=>row.status),['COMMITTED']);
    assert.deepEqual(reservationB.rows.map(row=>row.status),['COMMITTED']);
  },{migrate:true});
});
