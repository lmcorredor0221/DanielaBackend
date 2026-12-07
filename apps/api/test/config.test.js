import assert from 'node:assert/strict';

process.env.DATABASE_URL ??= 'postgresql://fixture.invalid/not-used';
const { loadConfig, sanitizeConfig, KNOWN_DEFAULT_SECRETS } = await import('../dist/config.js');

console.log('[api:test] Ejecutando pruebas de configuración y seguridad en producción (S11)...');

const validProdEnv = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgres://usuario:secreto_fuerte_prod@127.0.0.1:5432/bd_prod',
  APP_DATABASE_URL: 'postgres://app_runtime:app_secret_prod@127.0.0.1:5432/bd_prod',
  PG_BOSS_DATABASE_URL: 'postgres://boss_runtime:boss_secret_prod@127.0.0.1:5432/bd_prod',
  PORT: '4000',
  HOST: '0.0.0.0',
  AUTH_MODE: 'oidc',
  AI_MODE: 'live',
  ENABLE_DEMO_ENDPOINTS: 'false',
  JWT_SECRET: 'super_secure_jwt_secret_for_production_min_32',
  SESSION_SECRET: 'super_secure_session_secret_for_production_min_32',
  APP_KEK: 'a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4e5f67890'
};

// 1. En producción se exige una conexión institucional explícita y separada
{
  const withoutAuthMode = { ...validProdEnv, NODE_ENV: 'test' };
  delete withoutAuthMode.AUTH_MODE;
  assert.equal(loadConfig(withoutAuthMode).AUTH_MODE, 'oidc', 'an unset auth mode must fail closed to OIDC');
  assert.throws(
    () => loadConfig({ ...validProdEnv, NODE_ENV: 'test', DATABASE_URL: '', APP_DATABASE_URL: '', PG_BOSS_DATABASE_URL: '' }),
    (err) => err instanceof Error && err.message.includes('DATABASE_URL es requerida')
  );
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      APP_DATABASE_URL: ''
    });
  }, (err) => err instanceof Error && err.message.includes('APP_DATABASE_URL es obligatoria'));
  assert.throws(() => loadConfig({ ...validProdEnv, PG_BOSS_DATABASE_URL: '' }),
    (err) => err instanceof Error && err.message.includes('PG_BOSS_DATABASE_URL es obligatoria'));
  assert.throws(() => loadConfig({ ...validProdEnv, PG_BOSS_DATABASE_URL: validProdEnv.APP_DATABASE_URL }),
    (err) => err instanceof Error && err.message.includes('deben usar roles distintos'));
  assert.throws(() => loadConfig({ ...validProdEnv, PG_BOSS_CREATE_SCHEMA: 'true' }),
    (err) => err instanceof Error && err.message.includes('el broker no puede crear esquemas'));
  assert.throws(() => loadConfig({ ...validProdEnv, PG_BOSS_SCHEMA: 'pgboss;DROP SCHEMA public' }),
    (err) => err instanceof Error && err.message.includes('PG_BOSS_SCHEMA'));
}

// 2. En producción, AUTH_MODE demo debe ser terminantemente rechazado
{
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      AUTH_MODE: 'demo'
    });
  }, (err) => err instanceof Error && err.message.includes("AUTH_MODE 'demo' no está permitido en producción"));
}

// 3. En producción, AI_MODE simulated debe ser rechazado
{
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      AI_MODE: 'simulated'
    });
  }, (err) => err instanceof Error && err.message.includes("AI_MODE 'simulated' no está permitido en producción"));
}

// 4. En producción, ENABLE_DEMO_ENDPOINTS='true' debe ser rechazado
{
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      ENABLE_DEMO_ENDPOINTS: 'true'
    });
  }, (err) => err instanceof Error && err.message.includes('ENABLE_DEMO_ENDPOINTS no puede ser "true" en producción'));
}

// 5. En producción, secretos por defecto o centinelas conocidos deben ser rechazados
{
  // JWT_SECRET por defecto
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      JWT_SECRET: KNOWN_DEFAULT_SECRETS.JWT_SECRET
    });
  }, (err) => err instanceof Error && err.message.includes('JWT_SECRET debe ser configurado con un secreto seguro no predeterminado'));

  // SESSION_SECRET por defecto
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      SESSION_SECRET: KNOWN_DEFAULT_SECRETS.SESSION_SECRET
    });
  }, (err) => err instanceof Error && err.message.includes('SESSION_SECRET debe ser configurado con un secreto seguro no predeterminado'));

  // APP_KEK por defecto (64 hex chars)
  assert.throws(() => {
    loadConfig({
      ...validProdEnv,
      APP_KEK: KNOWN_DEFAULT_SECRETS.APP_KEK_64
    });
  }, (err) => err instanceof Error && err.message.includes('APP_KEK debe ser configurada con una clave segura no predeterminada'));
}

// 6. En producción con configuración segura y completa carga exitosamente
{
  const cfg = loadConfig(validProdEnv);
  assert.equal(cfg.NODE_ENV, 'production');
  assert.equal(cfg.DATABASE_URL, validProdEnv.APP_DATABASE_URL);
  assert.equal(cfg.PORT, 4000);
  assert.equal(cfg.HOST, '0.0.0.0');
  assert.equal(cfg.AUTH_MODE, 'oidc');
  assert.equal(cfg.AI_MODE, 'live');
  assert.equal(cfg.PG_BOSS_SCHEMA, 'pgboss');
  assert.equal(cfg.PG_BOSS_CREATE_SCHEMA, false, 'el broker de producción opera solo en esquema preaprovisionado');

  // 7. Sanitización protege logs y DTOs de centinelas y secretos
  const sanitized = sanitizeConfig(cfg);
  assert.equal(sanitized.JWT_SECRET, '***REDACTED***');
  assert.equal(sanitized.SESSION_SECRET, '***REDACTED***');
  assert.equal(sanitized.APP_KEK, '***REDACTED***');
  assert.ok(!String(sanitized.DATABASE_URL).includes('secreto_fuerte_prod'), 'La contraseña de DB debe estar enmascarada');
  assert.ok(String(sanitized.DATABASE_URL).includes('***REDACTED***'));
  assert.ok(!String(sanitized.APP_DATABASE_URL).includes('app_secret_prod'));
  assert.ok(!String(sanitized.PG_BOSS_DATABASE_URL).includes('boss_secret_prod'));
  assert.equal(sanitized.PG_BOSS_SCHEMA, 'pgboss');
  assert.equal(sanitized.PG_BOSS_CREATE_SCHEMA, false);
}

// A test-only schema-scoped DATABASE_URL must override an inherited app URL.
{
  const databaseUrl = 'postgres://test@127.0.0.1:55431/plataforma_test_disposable?options=-c%20search_path%3Dtest_scope%2Cpublic';
  const appDatabaseUrl = 'postgres://app@127.0.0.1:55431/plataforma_test_disposable';
  const cfg = loadConfig({ NODE_ENV: 'test', DATABASE_URL: databaseUrl, APP_DATABASE_URL: appDatabaseUrl });
  assert.equal(cfg.DATABASE_URL, databaseUrl);
  assert.equal(cfg.APP_DATABASE_URL, appDatabaseUrl);
  assert.equal(loadConfig({ NODE_ENV: 'development', DATABASE_URL: 'postgres://legacy/db', APP_DATABASE_URL: 'postgres://app/db' }).DATABASE_URL,
    'postgres://app/db', 'la precedencia existente de desarrollo debe conservarse');
}

console.log('[api:test] Todas las pruebas de configuración y centinelas completadas exitosamente.');
