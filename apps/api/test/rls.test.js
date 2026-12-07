import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';

test('T034 - Row Level Security (RLS) y aislamiento de inquilinos', async () => {
  await withTestDb(async (pool) => {
    const now = Date.now();

    // 1. Crear Tenants A y B usando conexión administradora (sin RLS activo)
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES 
        ('tnt_a', 'Colegio A', 'colegio-a', 'a.edu', 'ACTIVE', $1, $1),
        ('tnt_b', 'Colegio B', 'colegio-b', 'b.edu', 'ACTIVE', $1, $1);
    `, [now]);

    // Insertar usuarios iniciales
    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES 
        ('usr_a1', 'tnt_a', 'user_a@test.com', 'Usuario A', 'STUDENT', 'ACTIVE', $1),
        ('usr_b1', 'tnt_b', 'user_b@test.com', 'Usuario B', 'STUDENT', 'ACTIVE', $1);
    `, [now]);

    // Insertar evento inicial de auditoría
    await pool.query(`
      INSERT INTO audit_events (id, tenant_id, actor_id, actor_role, action, entity, entity_id, correlation_id, timestamp)
      VALUES ('aud_a1', 'tnt_a', 'usr_a1', 'STUDENT', 'LOGIN', 'auth', 'ses_1', 'cor_1', $1);
    `, [now]);

    // 2. Probar que bajo app_rw SIN app.tenant_id no se ven filas
    const noContextClient = await pool.connect();
    try {
      await noContextClient.query('BEGIN;');
      await noContextClient.query('SET LOCAL ROLE app_rw;');
      const emptyRes = await noContextClient.query('SELECT id, email FROM users;');
      assert.equal(emptyRes.rows.length, 0, 'Sin contexto de tenant no debe ver ninguna fila');
      await noContextClient.query('ROLLBACK;');
    } finally {
      noContextClient.release();
    }

    // 3. Probar que conTenant A solo ve datos de tnt_a y NO ve tnt_b
    await withTenant(pool, 'tnt_a', async (client) => {
      const res = await client.query('SELECT id, email, tenant_id FROM users;');
      assert.equal(res.rows.length, 1, 'Tenant A debe ver únicamente su usuario');
      assert.equal(res.rows[0].id, 'usr_a1');
      assert.equal(res.rows[0].tenant_id, 'tnt_a');
    });

    // 4. Probar que conTenant B solo ve datos de tnt_b
    await withTenant(pool, 'tnt_b', async (client) => {
      const res = await client.query('SELECT id, email, tenant_id FROM users;');
      assert.equal(res.rows.length, 1, 'Tenant B debe ver únicamente su usuario');
      assert.equal(res.rows[0].id, 'usr_b1');
      assert.equal(res.rows[0].tenant_id, 'tnt_b');
    });

    // 5. Probar que INSERT con tenant ajeno falla por violación de política WITH CHECK
    await assert.rejects(
      async () => {
        await withTenant(pool, 'tnt_a', async (client) => {
          await client.query(`
            INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
            VALUES ('usr_spoof', 'tnt_b', 'spoof@b.com', 'Spoof', 'STUDENT', 'ACTIVE', $1);
          `, [Date.now()]);
        });
      },
      (err) => {
        // En PostgreSQL la violación de WITH CHECK da error code 44000 o mensaje de check violation
        assert.ok(
          err.message.includes('row-level security policy') ||
          err.message.includes('seguridad de registros') ||
          err.message.includes('violates') ||
          err.code === '44000',
          `Debe rechazar inserción cross-tenant por RLS WITH CHECK (${err.message})`
        );
        return true;
      }
    );

    // 6. Probar que UPDATE / DELETE en audit_events falla para app_rw
    await assert.rejects(
      async () => {
        await withTenant(pool, 'tnt_a', async (client) => {
          await client.query("UPDATE audit_events SET action = 'ALTERED' WHERE id = 'aud_a1';");
        });
      },
      (err) => {
        assert.ok(
          err.message.includes('permission denied') || err.code === '42501',
          `Debe denegar UPDATE en audit_events para app_rw (${err.message})`
        );
        return true;
      }
    );

    await assert.rejects(
      async () => {
        await withTenant(pool, 'tnt_a', async (client) => {
          await client.query("DELETE FROM audit_events WHERE id = 'aud_a1';");
        });
      },
      (err) => {
        assert.ok(
          err.message.includes('permission denied') || err.code === '42501',
          `Debe denegar DELETE en audit_events para app_rw (${err.message})`
        );
        return true;
      }
    );

    // 7. Probar aislamiento de inquilinos en notification_preferences y notification_deliveries (D20)
    await withTenant(pool, 'tnt_a', async (client) => {
      await client.query(`
        INSERT INTO notification_preferences (tenant_id, user_id, email_enabled, in_app_enabled, updated_at)
        VALUES ('tnt_a', 'usr_a1', true, true, $1)
        ON CONFLICT (tenant_id, user_id) DO UPDATE SET email_enabled = EXCLUDED.email_enabled;
      `, [now]);
    });

    // Tenant B no debe ver preferencias de Tenant A
    await withTenant(pool, 'tnt_b', async (client) => {
      const res = await client.query('SELECT * FROM notification_preferences WHERE user_id = $1;', ['usr_a1']);
      assert.equal(res.rows.length, 0, 'Tenant B no debe ver preferencias de Tenant A');
    });

    // Inserción cross-tenant en notification_preferences debe fallar por RLS WITH CHECK
    await assert.rejects(
      async () => {
        await withTenant(pool, 'tnt_b', async (client) => {
          await client.query(`
            INSERT INTO notification_preferences (tenant_id, user_id, email_enabled, in_app_enabled, updated_at)
            VALUES ('tnt_a', 'usr_a1', false, false, $1);
          `, [Date.now()]);
        });
      },
      (err) => {
        assert.ok(
          err.message.includes('row-level security policy') ||
          err.message.includes('seguridad de registros') ||
          err.message.includes('violates') ||
          err.code === '44000',
          `Debe rechazar inserción cross-tenant en notification_preferences (${err.message})`
        );
        return true;
      }
    );
  });
});
