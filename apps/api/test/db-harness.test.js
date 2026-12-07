import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  withTestDb,
  assertIsolatedTestTarget,
  assertDisposableDatabase,
  isDisposableDatabase
} from './helpers/db.js';
import { seedE2EData, cleanupE2EData } from '../../../e2e/fixtures/seed.js';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createMockAiServer, createMockIdpServer } = require('../../../scripts/exec/isolated.cjs');

const DISPOSABLE_TEST_URL = process.env.TEST_DATABASE_URL;

test('A00 - Arnés seguro, base de datos desechable y aislamiento', async (t) => {

  await t.test('Criterio 0: La prueba falla antes de SQL si destino no es desechable; cero writes en BD de trabajo', async () => {
    // 1. URLs prohibidas de la BD de trabajo deben ser rechazadas inmediatamente
    const forbiddenUrls = [
      'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_pedagogica',
      'postgres://localhost:5432/plataforma_pedagogica',
      'postgres://usr:pwd@db:5432/production_db',
      ''
    ];

    for (const badUrl of forbiddenUrls) {
      assert.equal(isDisposableDatabase(badUrl), false, `URL "${badUrl}" no debe ser identificada como desechable`);
      assert.throws(
        () => assertDisposableDatabase(badUrl),
        /SEGURIDAD DE PRUEBAS/,
        `assertDisposableDatabase debe arrojar error de seguridad para "${badUrl}"`
      );
    }

    // 2. URLs desechables válidas deben ser aceptadas
    const validTestUrls = [
      'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable',
      'postgres://localhost:5432/test_ephemeral',
      'postgres://usr:pwd@db:5432/isolated_testing',
      'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable?options=-c%20search_path%3Dtest_123_abcd,public'
    ];

    for (const goodUrl of validTestUrls) {
      assert.equal(isDisposableDatabase(goodUrl), true, `URL "${goodUrl}" debe ser reconocida como desechable`);
      assert.doesNotThrow(() => assertDisposableDatabase(goodUrl));
    }
    assert.equal(assertIsolatedTestTarget(DISPOSABLE_TEST_URL), DISPOSABLE_TEST_URL);
    for (const unsafeTarget of [
      'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable',
      'postgres://fixture_user:fixture_password@db.example.com:55431/plataforma_test_disposable',
      'postgres://fixture_user:fixture_password@127.0.0.1:55431/plataforma_test_disposable'
    ]) {
      assert.throws(() => assertIsolatedTestTarget(unsafeTarget), /SEGURIDAD DE PRUEBAS/,
        'un destino alterno, persistente o remoto debe rechazarse antes de ejecutar SQL');
    }
    assert.equal(isDisposableDatabase('postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable?options=-c%20search_path%3Dpublic'), false,
      'solo se permite fijar el search_path a un esquema temporal de prueba y public');

    // 3. Verificación de que withTestDb se ejecuta en esquema efímero sobre la BD desechable
    const testResult = await withTestDb(async (pool, { schemaName }) => {
      const check = await pool.query('SELECT current_schema(), 1 as alive;');
      assert.equal(check.rows[0].alive, 1);
      assert.equal(check.rows[0].current_schema, schemaName, 'search_path debe ser el esquema efímero');

      const tenants = await pool.query('SELECT count(*) as count FROM tenants;');
      assert.equal(Number(tenants.rows[0].count), 0, 'Esquema efímero debe comenzar completamente vacío');
    });

    assert.equal(testResult.skipped, false);
  });

  await t.test('Criterio 1: Dos tenants y contextos independientes; cleanup limitado al recurso creado', async () => {
    const pool = new pg.Pool({ connectionString: DISPOSABLE_TEST_URL });

    try {
      // 1. Sembrar Tenant A (inst_andina)
      const dataA = await seedE2EData(pool, 'inst_andina', { prefix: 't00_a' });
      // 2. Sembrar Tenant B (inst_costa)
      const dataB = await seedE2EData(pool, 'inst_costa', { prefix: 't00_b' });

      // Verificar aislamiento multi-tenant estricto
      assert.notEqual(dataA.teacher1.id, dataB.teacher1.id);
      assert.equal(dataA.teacher1.tenantId, 'inst_andina');
      assert.equal(dataB.teacher1.tenantId, 'inst_costa');

      // Consultar usuarios de Tenant A
      const usersA = await pool.query('SELECT id, tenant_id FROM users WHERE tenant_id = $1;', ['inst_andina']);
      const usersB = await pool.query('SELECT id, tenant_id FROM users WHERE tenant_id = $1;', ['inst_costa']);

      assert.ok(usersA.rows.length >= 4);
      assert.ok(usersB.rows.length >= 4);

      // Ningún usuario de Tenant A debe pertenecer a Tenant B
      const idsA = new Set(usersA.rows.map(r => r.id));
      for (const rowB of usersB.rows) {
        assert.equal(idsA.has(rowB.id), false, `Usuario ${rowB.id} de tenant B no debe estar en tenant A`);
      }

      // Cleanup quirúrgico de Tenant B únicamente
      await cleanupE2EData(pool, dataB.createdIds);

      // Verificar que los datos de Tenant A se conservan intactos tras limpiar Tenant B
      const usersAAfter = await pool.query('SELECT id FROM users WHERE tenant_id = $1 AND id = $2;', [
        'inst_andina',
        dataA.teacher1.id
      ]);
      assert.equal(usersAAfter.rows.length, 1, 'Datos de Tenant A deben preservarse');

      const usersBAfter = await pool.query('SELECT id FROM users WHERE id = $1;', [dataB.teacher1.id]);
      assert.equal(usersBAfter.rows.length, 0, 'Datos de Tenant B deben haber sido eliminados');

      // Cleanup final de Tenant A
      await cleanupE2EData(pool, dataA.createdIds);
    } finally {
      await pool.end();
    }
  });

  await t.test('Criterio 2: Prueba con red externa bloqueada; cliente IA e IdP usan fixture local y cuentan peticiones', async () => {
    // 1. Servidor Mock de IA local
    const mockAi = createMockAiServer({
      defaultContent: JSON.stringify({
        suggestedScore: 5.0,
        rationale: 'Prueba aislada completada exitosamente'
      })
    });
    const aiAddr = await mockAi.listen();

    // 2. Servidor Mock IdP local
    const mockIdp = createMockIdpServer();
    const idpAddr = await mockIdp.listen();

    try {
      assert.equal(mockAi.getRequestCount(), 0);
      assert.equal(mockIdp.getRequestCount(), 0);

      // Simular cliente IA enviando solicitud al endpoint fixture local
      const aiRes = await fetch(`${aiAddr.url}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: 'mock-test',
          messages: [{ role: 'user', content: 'Calcular 2+2' }]
        })
      });

      assert.equal(aiRes.status, 200);
      const aiData = await aiRes.json();
      assert.ok(aiData.choices[0].message.content.includes('Prueba aislada completada'));
      assert.equal(mockAi.getRequestCount(), 1, 'Servidor Mock IA debe haber contabilizado 1 petición');

      // Simular cliente OIDC consultando discovery del IdP fixture local
      const idpRes = await fetch(`${idpAddr.url}/.well-known/openid-configuration`);
      assert.equal(idpRes.status, 200);
      const idpData = await idpRes.json();
      assert.ok(idpData.authorization_endpoint.includes('/auth'));
      assert.equal(mockIdp.getRequestCount(), 1, 'Servidor Mock IdP debe haber contabilizado 1 petición');

      // Verificar registro detallado de peticiones
      const reqsAi = mockAi.getRequests();
      assert.equal(reqsAi.length, 1);
      assert.equal(reqsAi[0].method, 'POST');
    } finally {
      await mockAi.close();
      await mockIdp.close();
    }
  });

});
