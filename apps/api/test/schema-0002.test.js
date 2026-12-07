import test from 'node:test';
import assert from 'node:assert/strict';
import { withTestDb } from './helpers/db.js';
import { newId } from '../dist/util/ids.js';

test('T033 - ids.ts genera IDs únicos sin colisiones', () => {
  const count = 50000;
  const set = new Set();
  for (let i = 0; i < count; i++) {
    const id = newId('tst');
    assert.ok(id.startsWith('tst_'), 'Debe tener prefijo correcto');
    set.add(id);
  }
  assert.equal(set.size, count, `Deben existir exactamente ${count} identificadores únicos`);
});

test('T033 - Migración 0002: verificación de esquema, columnas y aislamiento FK', async () => {
  await withTestDb(async (pool) => {
    // 1. Verificar columnas extendidas en final_evaluations
    const fevCols = await pool.query(`
      SELECT column_name, data_type 
      FROM information_schema.columns 
      WHERE table_schema = current_schema() AND table_name = 'final_evaluations' AND column_name IN ('criterion_results', 'decision', 'reasons', 'policy_version');
    `);
    const foundCols = fevCols.rows.map(r => r.column_name);
    assert.ok(foundCols.includes('criterion_results'), 'Debe incluir criterion_results');
    assert.ok(foundCols.includes('decision'), 'Debe incluir decision');
    assert.ok(foundCols.includes('reasons'), 'Debe incluir reasons');
    assert.ok(foundCols.includes('policy_version'), 'Debe incluir policy_version');

    // 2. Verificar que las nuevas tablas existen
    const tablesRes = await pool.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = current_schema() AND table_name IN (
        'auth_identities', 'auth_sessions', 'ai_calls', 'ai_usage_rollups', 
        'ai_price_catalog', 'evaluation_runs', 'knowledge_chunks', 
        'workshop_drafts', 'outbox_events', 'idempotency_keys', 'files', 
        'notifications', 'consent_records', 'feature_flags'
      );
    `);
    assert.equal(tablesRes.rows.length, 14, 'Deben haberse creado las 14 nuevas tablas');

    // 3. Crear 2 inquilinos para probar FKs compuestas
    const now = Date.now();
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES 
        ('tnt_a', 'Tenant A', 'tenant-a', 'a.test', 'ACTIVE', $1, $1),
        ('tnt_b', 'Tenant B', 'tenant-b', 'b.test', 'ACTIVE', $1, $1);
    `, [now]);

    // Insertar usuario en Tenant A
    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES ('usr_1', 'tnt_a', 'prof@tenant-a.com', 'Prof A', 'TEACHER', 'ACTIVE', $1);
    `, [now]);

    // Probar FK compuesta válida: identidad vinculada al usuario en Tenant A
    await pool.query(`
      INSERT INTO auth_identities (id, tenant_id, user_id, provider_type, provider_user_id, created_at, updated_at)
      VALUES ('idt_1', 'tnt_a', 'usr_1', 'LOCAL', 'prof@tenant-a.com', $1, $1);
    `, [now]);

    // Probar FK compuesta INVÁLIDA (Cross-tenant): intentar crear identidad en Tenant B apuntando a usr_1 de Tenant A
    await assert.rejects(
      async () => {
        await pool.query(`
          INSERT INTO auth_identities (id, tenant_id, user_id, provider_type, provider_user_id, created_at, updated_at)
          VALUES ('idt_cross', 'tnt_b', 'usr_1', 'LOCAL', 'cross@tenant-b.com', $1, $1);
        `, [now]);
      },
      (err) => {
        assert.ok(err.message.includes('foreign key constraint') || err.code === '23503', 'Debe rechazar FK compuesta cross-tenant');
        return true;
      }
    );

    // 4. Probar Full-Text Search en knowledge_chunks
    await pool.query(`
      INSERT INTO knowledge_chunks (id, tenant_id, source_id, chunk_index, title, content, created_at)
      VALUES 
        ('chk_1', 'tnt_a', 'src_1', 0, 'Metodología ABP', 'El aprendizaje basado en proyectos fomenta la pedagogía activa y la colaboración reflexiva.', $1),
        ('chk_2', 'tnt_a', 'src_1', 1, 'Cálculo Diferencial', 'Derivadas e integrales de funciones polinómicas en una variable real.', $1);
    `, [now]);

    const ftsSearch = await pool.query(`
      SELECT id, title 
      FROM knowledge_chunks 
      WHERE tenant_id = 'tnt_a' 
        AND search_vector @@ plainto_tsquery('spanish', 'pedagogías activas');
    `);
    assert.equal(ftsSearch.rows.length, 1, 'FTS debe encontrar el fragmento usando stemming en español');
    assert.equal(ftsSearch.rows[0].id, 'chk_1');
  });
});
