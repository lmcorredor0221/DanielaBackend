import test from 'node:test';
import assert from 'node:assert/strict';
import { getDbPool, closeDbPool } from '../dist/db/pool.js';
import {
  PgQuotaStore,
  QuotaGuard,
  QuotaExceededError,
  AiGateway,
  MockProviderAdapter,
  getPeriodYm
} from '@plataforma/ai-gateway';

test('T064 - Cuotas de IA en PostgreSQL (ai_usage_rollups) fail-closed y concurrencia segura', async () => {
  const pool = getDbPool();
  const now = Date.now();
  const testTenant = `inst_quota_pg_${now}`;

  const pgStore = new PgQuotaStore(pool);
  const guard = new QuotaGuard(pgStore);

  // 1. Tenant sin registro en BD => fail-closed inmediato
  await assert.rejects(
    async () => {
      await guard.checkQuotaAsync({
        tenantId: 'tenant_fantasma_sin_registro_pg',
        estimatedTokens: 500
      });
    },
    (err) => {
      assert.ok(err instanceof QuotaExceededError);
      assert.ok(err.message.includes('fail-closed'));
      return true;
    },
    'Tenant sin configuración en PostgreSQL debe ser rechazado fail-closed'
  );

  try {
    // 2. Sembrar tenant y configuración en PostgreSQL
    await pool.query(
      `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
       VALUES ($1, 'Institución Quotas PG', 'inst-quotas-pg', 'quotas.edu', 'ACTIVE', $2, $2)
       ON CONFLICT (id) DO NOTHING;`,
      [testTenant, now]
    );

    // Cuota: 20,000 tokens tope mensual y $10.00 USD
    await pool.query(
      `INSERT INTO tenant_ai_configs (
        id, tenant_id, active_provider, monthly_token_limit, monthly_budget_usd, alert_threshold_pct, updated_at
      ) VALUES (
        $1, $2, 'mock', 20000, 10.00, 80, $3
      ) ON CONFLICT (tenant_id) DO UPDATE SET
        monthly_token_limit = EXCLUDED.monthly_token_limit,
        monthly_budget_usd = EXCLUDED.monthly_budget_usd;`,
      [`cfg_${testTenant}`, testTenant, now]
    );

    // 3. Reserva normal dentro del límite
    const res1 = await guard.checkQuotaAsync({
      tenantId: testTenant,
      userId: 'usr_doc_1',
      estimatedTokens: 5000,
      estimatedCostUsd: 1.50,
      now
    });
    assert.equal(res1.allowed, true);

    // 4. Concurrencia masiva: 50 reservas paralelas de 2,000 tokens cada una
    // El límite total es 20,000 tokens. Ya hay 5,000 reservados. Quedan 15,000 de saldo.
    // Solo caben Math.floor(15000 / 2000) = 7 reservas más.
    const concurrentRequests = Array.from({ length: 50 }, (_, i) => ({
      tenantId: testTenant,
      userId: `usr_concurrent_${i}`,
      estimatedTokens: 2000,
      estimatedCostUsd: 0.10,
      now
    }));

    const results = await Promise.allSettled(
      concurrentRequests.map((req) => guard.checkQuotaAsync(req))
    );

    const approvedCount = results.filter((r) => r.status === 'fulfilled').length;
    const rejectedCount = results.filter((r) => r.status === 'rejected').length;

    // Con 15,000 disponibles y 2,000 por reserva, exactamente 7 deben pasar y 43 deben ser rechazadas
    assert.equal(approvedCount, 7, 'Exactamente 7 reservas concurrentes deben ser aprobadas');
    assert.equal(rejectedCount, 43, 'Exactamente 43 reservas deben ser bloqueadas');

    // 5. Verificar que en la base de datos el total no excedió el tope de 20,000
    const periodYm = getPeriodYm(now);
    const dbUsage = await pgStore.getUsage(testTenant, periodYm);
    assert.ok(dbUsage, 'Debe existir registro en ai_usage_rollups');
    // Total tokens: 5,000 iniciales + 7 * 2,000 = 19,000 <= 20,000
    assert.equal(dbUsage.totalTokens, 19000);
    assert.ok(dbUsage.totalTokens <= 20000, 'El total consumido no puede exceder el tope configurado');

    // 6. Cambio de mes (en zona America/Bogota) reinicia el periodo
    const nextMonthMs = now + 35 * 24 * 60 * 60 * 1000;
    const nextMonthYm = getPeriodYm(nextMonthMs);
    assert.notEqual(nextMonthYm, periodYm, 'El periodo siguiente debe ser distinto');

    const resNextMonth = await guard.checkQuotaAsync({
      tenantId: testTenant,
      userId: 'usr_doc_1',
      estimatedTokens: 10000,
      estimatedCostUsd: 2.00,
      now: nextMonthMs
    });
    assert.equal(resNextMonth.allowed, true);

    const nextMonthUsage = await pgStore.getUsage(testTenant, nextMonthYm);
    assert.ok(nextMonthUsage);
    assert.equal(nextMonthUsage.totalTokens, 10000);

  } finally {
    // Limpieza
    await pool.query('DELETE FROM ai_usage_rollups WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenants WHERE id = $1;', [testTenant]);
  }
});

test('E32 - PostgreSQL: reconciliación de reservas, liberación tras fallo y cuota agotada no invoca proveedor', async () => {
  const pool = getDbPool();
  const now = Date.now();
  const testTenant = `inst_e32_${now}`;
  const pgStore = new PgQuotaStore(pool);
  const guard = new QuotaGuard(pgStore);

  try {
    await pool.query(
      `INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
       VALUES ($1, 'Tenant E32', 'inst-e32', 'e32.edu', 'ACTIVE', $2, $2)
       ON CONFLICT (id) DO NOTHING;`,
      [testTenant, now]
    );

    // Límite: 5,000 tokens y $2.00 USD
    await pool.query(
      `INSERT INTO tenant_ai_configs (
        id, tenant_id, active_provider, monthly_token_limit, monthly_budget_usd, alert_threshold_pct, updated_at
      ) VALUES (
        $1, $2, 'mock', 5000, 2.00, 80, $3
      );`,
      [`cfg_${testTenant}`, testTenant, now]
    );

    const periodYm = getPeriodYm(now);

    // 1. Reserva y liberación tras fallo en PostgreSQL
    await guard.checkQuotaAsync({
      tenantId: testTenant,
      estimatedTokens: 3000,
      estimatedCostUsd: 1.00,
      now
    });

    let dbUsage = await pgStore.getUsage(testTenant, periodYm);
    assert.equal(dbUsage?.totalTokens, 3000);
    assert.equal(dbUsage?.totalCalls, 1);

    // Liberar reserva por fallo simulado
    await guard.releaseReservationAsync({
      tenantId: testTenant,
      estimatedTokens: 3000,
      estimatedCostUsd: 1.00,
      now
    });

    dbUsage = await pgStore.getUsage(testTenant, periodYm);
    assert.equal(dbUsage?.totalTokens, 0, 'Liberar reserva en PostgreSQL debe revertir tokens a 0');
    assert.equal(dbUsage?.totalCalls, 0, 'Liberar reserva en PostgreSQL debe revertir llamadas a 0');

    // 2. Reconciliación sin doble conteo: estimar 2000 y confirmar 300 in + 200 out
    await guard.checkQuotaAsync({
      tenantId: testTenant,
      estimatedTokens: 2000,
      estimatedCostUsd: 0.50,
      now
    });

    await guard.recordUsageAsync({
      tenantId: testTenant,
      estimatedTokens: 2000,
      estimatedCostUsd: 0.50,
      inputTokens: 300,
      outputTokens: 200,
      cachedTokens: 100,
      costUsd: 0.08,
      now
    });

    dbUsage = await pgStore.getUsage(testTenant, periodYm);
    assert.equal(dbUsage?.totalTokens, 500, 'Consumo total debe ser 300 in + 200 out = 500 tokens (sin doble cobro)');
    assert.equal(dbUsage?.totalCostUsd, 0.08, 'Costo acumulado debe reflejar el costo reconciliado exacto');
    assert.equal(dbUsage?.totalCalls, 1);

    // 3. AiGateway: cuota agotada NO invoca al proveedor
    let adapterInvoked = false;
    const testAdapter = new MockProviderAdapter();
    const originalComplete = testAdapter.complete.bind(testAdapter);
    testAdapter.complete = async (params) => {
      adapterInvoked = true;
      return originalComplete(params);
    };

    const gateway = new AiGateway(guard, testAdapter);

    // Agotar cuota restante (quedan 4,500 de 5,000)
    await pool.query(
      `UPDATE ai_usage_rollups SET total_input_tokens = 5000 WHERE tenant_id = $1 AND period_ym = $2;`,
      [testTenant, periodYm]
    );

    await assert.rejects(
      async () => {
        await gateway.execute({
          requestId: 'req_blocked_quota',
          correlationId: 'cor_blocked_quota',
          tenantId: testTenant,
          agentType: 'TUTOR',
          policyVersion: 'v1.0',
          constraints: { maxOutputTokens: 200 },
          input: { prompt: 'Debe ser bloqueado antes del proveedor' }
        });
      },
      (err) => {
        assert.ok(err instanceof QuotaExceededError);
        return true;
      }
    );

    assert.equal(adapterInvoked, false, 'Proveedor NO debe ser invocado cuando la cuota está agotada');
  } finally {
    await pool.query('DELETE FROM ai_usage_rollups WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenant_ai_configs WHERE tenant_id = $1;', [testTenant]);
    await pool.query('DELETE FROM tenants WHERE id = $1;', [testTenant]);
    await closeDbPool();
  }
});
