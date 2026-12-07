#!/usr/bin/env node
/**
 * ops/monitoring.cjs
 * Monitor operativo y generador de alertas para salud de BD, worker, colas y cuotas (O62).
 * Protege estrictamente la privacidad: NO expone PII en logs ni alertas.
 */
require('dotenv').config();
const pg = require('pg');

async function checkSystemHealth(customDbUrl) {
  const dbUrl = customDbUrl || process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL must be explicitly configured.');
  const alerts = [];
  const status = {
    db: 'UNKNOWN',
    outboxPending: 0,
    outboxFailed: 0,
    authFailuresLast10m: 0,
    activeTenants: 0
  };

  const pool = new pg.Pool({ connectionString: dbUrl });

  try {
    // 1. Probar conectividad de BD
    await pool.query('SELECT 1;');
    status.db = 'HEALTHY';
  } catch (err) {
    status.db = 'DOWN';
    alerts.push({
      level: 'CRITICAL',
      code: 'ALARM_DB_DOWN',
      message: 'Base de datos no responde a consultas básicas de salud.'
    });
    return { status, alerts };
  }

  try {
    // 2. Comprobar eventos acumulados o estancados en outbox
    const outboxRes = await pool.query(`
      SELECT status, COUNT(*)::int as count
      FROM outbox_events
      GROUP BY status;
    `);

    for (const r of outboxRes.rows) {
      if (r.status === 'PENDING') status.outboxPending = r.count;
      if (r.status === 'FAILED') status.outboxFailed = r.count;
    }

    if (status.outboxPending > 100) {
      alerts.push({
        level: 'WARNING',
        code: 'ALARM_OUTBOX_BACKLOG',
        message: `Acumulación inusual en cola outbox: ${status.outboxPending} eventos pendientes.`
      });
    }

    if (status.outboxFailed > 10) {
      alerts.push({
        level: 'ERROR',
        code: 'ALARM_OUTBOX_FAILURES',
        message: `Errores acumulados en outbox: ${status.outboxFailed} eventos fallidos.`
      });
    }

    // 3. Comprobar intentos fallidos de autenticación (sin exponer usuarios ni IPs completas)
    const tenMinutesAgo = Date.now() - (10 * 60 * 1000);
    const authRes = await pool.query(`
      SELECT COUNT(*)::int as count
      FROM audit_events
      WHERE action = 'AUTH_LOGIN_FAILED'
        AND timestamp >= $1;
    `, [tenMinutesAgo]);

    status.authFailuresLast10m = authRes.rows[0]?.count || 0;
    if (status.authFailuresLast10m > 30) {
      alerts.push({
        level: 'WARNING',
        code: 'ALARM_AUTH_ANOMALY',
        message: `Pico anómalo de ${status.authFailuresLast10m} fallos de autenticación en los últimos 10 minutos.`
      });
    }

    // 4. Conteo de tenants activos
    const tenantsRes = await pool.query(`SELECT COUNT(*)::int as count FROM tenants;`);
    status.activeTenants = tenantsRes.rows[0]?.count || 0;

  } catch (queryErr) {
    alerts.push({
      level: 'ERROR',
      code: 'ALARM_METRICS_QUERY_FAILED',
      message: `Fallo al recolectar métricas de salud: ${queryErr.message}`
    });
  } finally {
    await pool.end();
  }

  return { status, alerts };
}

if (require.main === module) {
  checkSystemHealth().then((res) => {
    console.log(JSON.stringify(res, null, 2));
  }).catch((err) => {
    console.error('Error ejecutando monitor:', err.message);
    process.exit(1);
  });
}

module.exports = { checkSystemHealth };
