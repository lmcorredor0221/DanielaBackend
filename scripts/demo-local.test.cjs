const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { validatePlatformUrl, loadLocalConfig, processEnvironment, localAuthAccessKeyConfig, assertLivePurposeQuotaConfig, resolveMigrationDatabaseUrl, localServicePlan, platformControlReady, writePublicClientConfig } = require('./demo-local.cjs');

const SAFE_URL = 'postgresql://fixture_user:fixture_password@127.0.0.1:5432/plataforma_pedagogica';

test('acepta la base local de plataforma en el puerto existente', () => {
  assert.deepEqual(validatePlatformUrl(SAFE_URL), { host: '127.0.0.1', port: 5432, database: 'plataforma_pedagogica' });
});

test('rechaza DB, puerto u host que no sean la plataforma local', () => {
  for (const url of [
    SAFE_URL.replace('127.0.0.1', 'remote.example'),
    SAFE_URL.replace(':5432/', ':5434/'),
    SAFE_URL.replace('/plataforma_pedagogica', '/andina_demo_local')
  ]) assert.throws(() => validatePlatformUrl(url));
});

test('variables del proceso prevalecen sobre .env y el arranque admite configuración ambiental explícita', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'andina-local-config-'));
  try {
    fs.writeFileSync(path.join(dir, '.env'), [
      `DATABASE_URL=${SAFE_URL}`,
      'PLATFORM_JWT_SECRET=archivo-secret-antiguo',
      'ANDINA_AI_MODE=simulated'
    ].join('\n'));
    const config = loadLocalConfig({ root: dir, env: {
      DATABASE_URL: SAFE_URL.replace(':5432/', ':5433/'),
      PLATFORM_JWT_SECRET: 'proceso-secret-prioritario',
      ANDINA_AI_MODE: 'live'
    } });
    assert.equal(config.DATABASE_URL, SAFE_URL.replace(':5432/', ':5433/'));
    assert.equal(config.PLATFORM_JWT_SECRET, 'proceso-secret-prioritario');
    assert.equal(config.ANDINA_AI_MODE, 'live');
    const envOnly = loadLocalConfig({ root: path.join(dir, 'without-file'), env: { DATABASE_URL: SAFE_URL } });
    assert.equal(envOnly.DATABASE_URL, SAFE_URL);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('acepta la instancia aislada y supervisa el modelo local solo cuando está habilitado',()=>{
 assert.equal(validatePlatformUrl(SAFE_URL.replace(':5432/',':5433/')).port,5433);
 const services=localServicePlan({KNOWLEDGE_HYBRID_ENABLED:'true',DANIELA_EMBEDDING_PYTHON:'python.exe',PLATFORM_DATABASE_URL:SAFE_URL,PLATFORM_JWT_SECRET:'d'.repeat(48)});
 assert.match(services[1].env.OUTBOX_EVENT_TYPES,/knowledge_embedding/);
 assert.equal(services[2].name,'platform-api');
 assert.equal(services[2].env.PLATFORM_DATABASE_URL,SAFE_URL);
 assert.equal(services[3].name,'platform-probe-worker');
 assert.equal(services[3].env.PLATFORM_PROBE_WORKER,'true');
 assert.equal(services[3].env.OUTBOX_EVENT_TYPES,'platform_ai_connection_probe');
 assert.equal(services[4].command,'python.exe');
 assert.throws(()=>localServicePlan({PLATFORM_DATABASE_URL:SAFE_URL}),/deben configurarse juntos/);
 assert.throws(()=>localServicePlan({PLATFORM_DATABASE_URL:SAFE_URL,PLATFORM_JWT_SECRET:'d'.repeat(48),PLATFORM_HOST:'0.0.0.0'}),/loopback/);
});

test('la configuración de ejecución fuerza auth local, endpoints demo cerrados y simulación de IA por defecto', () => {
  const env = processEnvironment({ DATABASE_URL: SAFE_URL, JWT_SECRET: 'a'.repeat(48), SESSION_SECRET: 'b'.repeat(48), APP_KEK: 'c'.repeat(64) }, 'simulated');
  assert.equal(env.DATABASE_URL, SAFE_URL);
  assert.equal(env.AUTH_MODE, 'local');
  assert.equal(env.DEFAULT_TENANT_ID, 'inst_andina');
  assert.equal(env.ENABLE_DEMO_ENDPOINTS, 'false');
  assert.equal(env.AI_MODE, 'simulated');
  assert.equal(env.OPENAI_API_KEY, '');
  assert.equal(env.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID, 'local_dev_v1');
  assert.ok(JSON.parse(env.AUTH_ACCESS_HMAC_KEYS_JSON).local_dev_v1);
});

test('el HMAC local es estable, separado de APP_KEK y exige keyring explícito si se activa discovery', () => {
  const config={APP_KEK:'c'.repeat(64)};
  const first=localAuthAccessKeyConfig(config),second=localAuthAccessKeyConfig(config);
  assert.deepEqual(first,second);
  assert.notEqual(JSON.parse(first.AUTH_ACCESS_HMAC_KEYS_JSON).local_dev_v1,config.APP_KEK);
  assert.deepEqual(localAuthAccessKeyConfig({AUTH_ACCESS_HMAC_KEYS_JSON:'{"local":"key"}',AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'local'}),
    {AUTH_ACCESS_HMAC_KEYS_JSON:'{"local":"key"}',AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'local'});
  assert.throws(()=>localAuthAccessKeyConfig({AUTH_ACCESS_DISCOVERY_ENABLED:'true'}),/keyring HMAC explícito/);
});

test('runtime, PgBoss y migraciones usan credenciales separadas cuando se configuran', () => {
  const appUrl='postgres://app_runtime:app-only@127.0.0.1:5432/plataforma_pedagogica';
  const bossUrl='postgres://boss_runtime:boss-only@127.0.0.1:5432/plataforma_pedagogica';
  const migrationUrl='postgres://migration_ops:migration-only@127.0.0.1:5432/plataforma_pedagogica';
  const env=processEnvironment({DATABASE_URL:SAFE_URL,APP_DATABASE_URL:appUrl,PG_BOSS_DATABASE_URL:bossUrl},'simulated');
  assert.equal(env.DATABASE_URL,appUrl);
  assert.equal(env.APP_DATABASE_URL,appUrl);
  assert.equal(env.PG_BOSS_DATABASE_URL,undefined,'la credencial del broker no se exporta a todos los procesos');
  assert.equal(env.MIGRATION_DATABASE_URL,undefined,'la credencial operacional no se exporta a runtime');
  const services=localServicePlan({DATABASE_URL:SAFE_URL,APP_DATABASE_URL:appUrl,PG_BOSS_DATABASE_URL:bossUrl});
  assert.equal(services[0].env.PG_BOSS_DATABASE_URL,undefined,'el API no recibe acceso al broker');
  assert.equal(services[0].env.PG_BOSS_SCHEMA,undefined,'el API no recibe configuración interna del broker');
  assert.equal(services[1].env.APP_DATABASE_URL,appUrl);
  assert.equal(services[1].env.PG_BOSS_DATABASE_URL,bossUrl);
  assert.equal(services[1].env.PG_BOSS_CREATE_SCHEMA,'false','el broker separado no crea esquemas');
  assert.equal(resolveMigrationDatabaseUrl({DATABASE_URL:SAFE_URL,MIGRATION_DATABASE_URL:migrationUrl}),migrationUrl);
});

test('runtime local conserva compatibilidad temporal al no definir APP_DATABASE_URL', () => {
  const env=processEnvironment({DATABASE_URL:SAFE_URL},'simulated');
  assert.equal(env.DATABASE_URL,SAFE_URL);
  assert.equal(env.APP_DATABASE_URL,undefined);
  assert.equal(env.PG_BOSS_DATABASE_URL,undefined);
  assert.equal(localServicePlan({DATABASE_URL:SAFE_URL})[1].env.PG_BOSS_DATABASE_URL,SAFE_URL);
  assert.equal(localServicePlan({DATABASE_URL:SAFE_URL})[1].env.PG_BOSS_CREATE_SCHEMA,'true','el fallback local conserva el bootstrap legado');
  assert.equal(resolveMigrationDatabaseUrl({DATABASE_URL:SAFE_URL}),SAFE_URL);
});

test('modo simulado no exige cuotas por propósito', () => {
  assert.equal(assertLivePurposeQuotaConfig('simulated', {}), undefined);
});

test('modo LIVE falla cerrado si faltan cuotas completas de autoría o pruebas docentes', () => {
  assert.throws(() => assertLivePurposeQuotaConfig('live', {}), /AUTHORING, TEACHER_TESTING/);
  assert.throws(() => assertLivePurposeQuotaConfig('live', { AUTHORING: { monthlyTokenLimit: 1000, monthlyBudgetUsd: 1, dailyTokensPerUser: 100 } }), /TEACHER_TESTING/);
  assert.throws(() => assertLivePurposeQuotaConfig('live', { AUTHORING: { monthlyTokenLimit: 1000, monthlyBudgetUsd: 1, dailyTokensPerUser: 100 }, TEACHER_TESTING: { monthlyTokenLimit: 1000, monthlyBudgetUsd: 0, dailyTokensPerUser: 100 } }), /TEACHER_TESTING/);
});

test('modo LIVE permite pasar el gate solo con límites positivos completos', () => {
  const limits = {
    AUTHORING: { monthlyTokenLimit: 1000, monthlyBudgetUsd: 1, dailyTokensPerUser: 100 },
    TEACHER_TESTING: { monthlyTokenLimit: 2000, monthlyBudgetUsd: 2, dailyTokensPerUser: 200 }
  };
  assert.equal(assertLivePurposeQuotaConfig('live', limits), undefined);
});

test('el readiness global exige API disponible y ruta /me montada en el proxy de mismo origen', async () => {
  const urls = [];
  const readyFetch = async url => {
    urls.push(url);
    return url.endsWith('/readyz')
      ? { ok: true, status: 200, json: async () => ({ status: 'READY' }) }
      : { ok: false, status: 401 };
  };
  assert.equal(await platformControlReady('http://127.0.0.1:3000', 'http://127.0.0.1:3001', readyFetch), true);
  assert.deepEqual(urls, ['http://127.0.0.1:3001/readyz', 'http://127.0.0.1:3000/api/v1/platform/auth/me']);
  assert.equal(await platformControlReady('http://127.0.0.1:3000', 'http://127.0.0.1:3001', async url =>
    url.endsWith('/readyz') ? { ok: false, status: 503, json: async () => ({ status: 'NOT_READY' }) } : { status: 401 }), false);
  assert.equal(await platformControlReady('http://127.0.0.1:3000', 'http://127.0.0.1:3001', async url =>
    url.endsWith('/readyz') ? { ok: true, status: 200, json: async () => ({ status: 'READY' }) } : { status: 503 }), false);
});

test('la configuración pública cliente contiene solo modo y tenant canónicos, sin secretos', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'andina-client-config-'));
  try {
    assert.deepEqual(writePublicClientConfig(dir), { authMode: 'local', tenantId: 'inst_andina', timeoutProfiles: { aiInteractiveMs: 120000, aiMinimumMs: 45000 } });
    const contents = fs.readFileSync(path.join(dir, 'config.json'), 'utf8');
    assert.deepEqual(JSON.parse(contents), { authMode: 'local', tenantId: 'inst_andina', timeoutProfiles: { aiInteractiveMs: 120000, aiMinimumMs: 45000 } });
    assert.doesNotMatch(contents, /secret|password|api.?key|DATABASE_URL/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('el worker local descubre todos los tenants y solo habilita tipos institucionales autorizados', () => {
  const services=localServicePlan();
  assert.equal(services[0].name,'api');
  assert.equal(services[1].name,'authoring-worker');
  assert.equal(services[1].entry,'apps/api/src/jobs/worker-main.ts');
  assert.equal(services[1].env.OUTBOX_TENANT_ID,undefined);
  assert.equal(services[1].env.OUTBOX_EVENT_TYPES,'evaluate_evidence,authoring_generation,document_ingestion,curriculum_import,reinforcement_validation_ready,roster_import,academic_rollover');
  assert.equal(services[1].env.DB_POOL_MAX,'4');
  assert.equal(services[1].env.PG_BOSS_POOL_MAX,'2');
  assert.equal(services[1].env.AUTH_ACCESS_DELIVERY_KEYRING_JSON,'','authoring worker never receives auth delivery keys');
  assert.equal(services[1].env.AUTH_MAIL_PASSWORD,'','authoring worker never receives SMTP credentials');
  assert.equal(services[0].env.AUTH_ACCESS_DELIVERY_KEYRING_JSON,'','API receives no delivery key when mail is not ready');
  assert.equal(services.length,2,'sin credenciales globales no se inicia la administración de plataforma');
  const enabled=localServicePlan({PLATFORM_DATABASE_URL:SAFE_URL,PLATFORM_JWT_SECRET:'d'.repeat(48)});
  assert.equal(enabled[2].name,'platform-api');assert.equal(enabled[2].env.PLATFORM_PORT,'3001');
  assert.equal(enabled[2].env.DATABASE_URL,'');assert.equal(enabled[2].env.JWT_SECRET,'');
  assert.equal(enabled[2].env.SESSION_SECRET,'');
  assert.equal(enabled[0].env.PLATFORM_DATABASE_URL,'');assert.equal(enabled[0].env.PLATFORM_JWT_SECRET,'');
  assert.equal(enabled[2].env.PLATFORM_JWT_SECRET,'d'.repeat(48));
  assert.deepEqual(enabled[3],{name:'platform-probe-worker',entry:'apps/api/src/jobs/worker-main.ts',env:{PLATFORM_PROBE_WORKER:'true',PLATFORM_DATABASE_URL:'',PLATFORM_JWT_SECRET:'',PLATFORM_CONTROL_SCHEMA:'platform_control',PG_BOSS_SCHEMA:undefined,DB_POOL_MAX:'1',PG_BOSS_POOL_MAX:'2',WORKER_LOCAL_CONCURRENCY:'2',OUTBOX_BATCH_SIZE:'10',OUTBOX_POLL_INTERVAL_MS:'3000',OUTBOX_EVENT_TYPES:'platform_ai_connection_probe',OUTBOX_QUEUE_PREFIX:'andina_platform_',PG_BOSS_CREATE_SCHEMA:'true'}});
  assert.doesNotMatch(services[1].env.OUTBOX_EVENT_TYPES,/platform_ai_connection_probe/);
  assert.doesNotMatch(services[1].env.OUTBOX_EVENT_TYPES,/notify|lti|auth_email_delivery/i);
});

test('el worker de autenticación es opcional y recibe secretos separados del API y del authoring worker', () => {
  const key = Buffer.alloc(32, 7).toString('hex');
  const config = {
    DATABASE_URL: SAFE_URL,
    PLATFORM_DATABASE_URL: SAFE_URL,
    PLATFORM_JWT_SECRET: 'local-platform-test-secret',
    AUTH_ACCESS_DISCOVERY_ENABLED: 'true',
    PUBLIC_AUTH_ORIGIN: 'http://localhost:3000',
    AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({ hmac1: key }),
    AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'hmac1',
    AUTH_ACCESS_MAIL_WORKER_ENABLED: 'true',
    AUTH_ACCESS_MAIL_DATABASE_URL: 'postgres://auth_mail_executor_login:local-test-password@127.0.0.1:5432/plataforma_pedagogica',
    AUTH_ACCESS_DELIVERY_KEYRING_JSON: JSON.stringify({ delivery1: key }),
    AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID: 'delivery1',
    AUTH_MAIL_ENABLED: 'true', AUTH_MAIL_HOST: 'smtp.example.test', AUTH_MAIL_PORT: '587',
    AUTH_MAIL_USER: 'fixture-user', AUTH_MAIL_PASSWORD: 'fixture-password', AUTH_MAIL_FROM: 'daniela@example.test'
  };
  const apiEnv = processEnvironment(config, 'simulated');
  assert.equal(apiEnv.AUTH_MAIL_READY, 'true');
  assert.equal(apiEnv.AUTH_ACCESS_MAIL_DATABASE_URL, '');
  assert.equal(apiEnv.AUTH_ACCESS_DELIVERY_KEYRING_JSON, '');
  assert.equal(apiEnv.AUTH_MAIL_PASSWORD, '');

  const services = localServicePlan(config);
  const api = services.find(service => service.name === 'api');
  assert.equal(api.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, config.AUTH_ACCESS_DELIVERY_KEYRING_JSON,
    'API receives only the codec keyring needed to encrypt enqueued payloads');
  assert.equal(api.env.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID, 'delivery1');
  assert.equal(api.env.AUTH_ACCESS_MAIL_DATABASE_URL, undefined, 'API never receives worker database URL');
  assert.equal(api.env.AUTH_MAIL_PASSWORD, undefined, 'API never receives SMTP credentials');
  const worker = services.find(service => service.name === 'auth-mail-worker');
  const authoring = services.find(service => service.name === 'authoring-worker');
  assert.equal(worker.entry, 'apps/api/src/jobs/auth-access-mail-worker-main.ts');
  assert.equal(worker.env.AUTH_ACCESS_MAIL_DATABASE_URL, config.AUTH_ACCESS_MAIL_DATABASE_URL);
  assert.equal(worker.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, config.AUTH_ACCESS_DELIVERY_KEYRING_JSON);
  assert.equal(worker.env.AUTH_MAIL_PASSWORD, 'fixture-password');
  assert.equal(worker.env.DATABASE_URL, '','no fallback to the API database URL');
  assert.equal(worker.env.DEEPSEEK_API_KEY, '','mail worker does not receive AI credentials');
  assert.equal(authoring.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, '');
  assert.equal(authoring.env.AUTH_MAIL_PASSWORD, '');
  const platform = services.find(service => service.name === 'platform-api');
  assert.equal(platform.env.AUTH_MAIL_READY, 'true', 'platform console receives readiness only');
  assert.equal(platform.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, undefined);
  assert.equal(platform.env.AUTH_MAIL_PASSWORD, undefined);

  assert.throws(() => localServicePlan({ ...config, AUTH_ACCESS_MAIL_DATABASE_URL: undefined }), /AUTH_ACCESS_MAIL_DATABASE_URL/);
  assert.throws(() => localServicePlan({ ...config, AUTH_ACCESS_MAIL_DATABASE_URL: config.AUTH_ACCESS_MAIL_DATABASE_URL.replace('auth_mail_executor_login', 'app_rw') }), /auth_mail_executor_login/);
  assert.throws(() => localServicePlan({ ...config, AUTH_ACCESS_DISCOVERY_ENABLED: 'false' }), /AUTH_ACCESS_DISCOVERY_ENABLED/);
});

test('PA12-T04: el worker local puede hacer retención sin discovery/SMTP y mantiene sus secretos aislados', () => {
  const config = {
    DATABASE_URL: SAFE_URL,
    AUTH_ACCESS_MAIL_WORKER_ENABLED: 'true',
    AUTH_ACCESS_MAIL_DATABASE_URL: 'postgres://auth_mail_executor_login:local-test-password@127.0.0.1:5432/plataforma_pedagogica',
    AUTH_ACCESS_DISCOVERY_ENABLED: 'false',
    AUTH_MAIL_ENABLED: 'false'
  };
  const services = localServicePlan(config);
  const api = services.find(service => service.name === 'api');
  const authoring = services.find(service => service.name === 'authoring-worker');
  const worker = services.find(service => service.name === 'auth-mail-worker');
  assert.ok(worker);
  assert.equal(worker.env.AUTH_ACCESS_DISCOVERY_ENABLED, 'false');
  assert.equal(worker.env.AUTH_ACCESS_MAIL_WORKER_ENABLED, 'true');
  assert.equal(worker.env.AUTH_MAIL_ENABLED, 'false');
  assert.equal(worker.env.AUTH_ACCESS_MAIL_DATABASE_URL, config.AUTH_ACCESS_MAIL_DATABASE_URL);
  assert.equal(worker.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, '');
  assert.equal(worker.env.AUTH_MAIL_PASSWORD, '');
  assert.equal(worker.env.DATABASE_URL, '');
  assert.equal(api.env.AUTH_ACCESS_MAIL_DATABASE_URL, undefined);
  assert.equal(api.env.AUTH_MAIL_PASSWORD, undefined);
  assert.equal(authoring.env.AUTH_ACCESS_MAIL_DATABASE_URL, '');
  assert.equal(authoring.env.AUTH_ACCESS_DELIVERY_KEYRING_JSON, '');
  assert.equal(authoring.env.AUTH_MAIL_PASSWORD, '');
  assert.throws(() => localServicePlan({ ...config, AUTH_ACCESS_MAIL_DATABASE_URL: undefined }), /AUTH_ACCESS_MAIL_DATABASE_URL/);
  assert.throws(() => localServicePlan({ ...config, AUTH_MAIL_ENABLED: 'true', AUTH_ACCESS_DISCOVERY_ENABLED: 'false' }), /AUTH_ACCESS_DISCOVERY_ENABLED=true/);
});
