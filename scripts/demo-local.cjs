const fs = require('fs');
const crypto = require('node:crypto');
const net = require('net');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const dotenv = require('dotenv');
const { Client } = require('pg');
const { runMigrations } = require('./migrate-db.cjs');

const ROOT = path.resolve(__dirname, '..');
const DB_HOST = '127.0.0.1';
const DB_PORT = '5432';
const DB_NAME = 'plataforma_pedagogica';
const API_HOST = '127.0.0.1';
const API_PORT = '3000';
const LOCAL_CONFIG_KEYS = new Set([
  'DATABASE_URL', 'APP_DATABASE_URL', 'MIGRATION_DATABASE_URL', 'PG_BOSS_DATABASE_URL', 'PG_BOSS_SCHEMA', 'PG_BOSS_CREATE_SCHEMA',
  'JWT_SECRET', 'SESSION_SECRET', 'APP_KEK', 'ALLOWED_ORIGINS', 'DB_POOL_MAX', 'DB_TIMEOUT_MS', 'AI_MODE', 'ANDINA_AI_MODE',
  'OPENAI_API_KEY', 'GEMINI_API_KEY', 'DEEPSEEK_API_KEY', 'KNOWLEDGE_HYBRID_ENABLED', 'DANIELA_EMBEDDING_SECRET',
  'DANIELA_EMBEDDING_MODEL_DIR', 'DANIELA_EMBEDDING_PORT', 'DANIELA_EMBEDDING_PYTHON', 'DANIELA_PG_BIN', 'DANIELA_PG_DATA',
  'PLATFORM_DATABASE_URL', 'PLATFORM_JWT_SECRET', 'PLATFORM_HOST', 'PLATFORM_PORT', 'PLATFORM_CONTROL_SCHEMA',
  'PLATFORM_ALLOWED_ORIGINS', 'PLATFORM_COOKIE_SECURE', 'AUTH_ACCESS_DISCOVERY_ENABLED', 'PUBLIC_AUTH_ORIGIN',
  'AUTH_ACCESS_HMAC_KEYS_JSON', 'AUTH_ACCESS_HMAC_ACTIVE_KEY_ID', 'AUTH_ACCESS_LIMITS_JSON',
  'STUDENT_INTERACTION_POOL_MAX', 'PG_BOSS_POOL_MAX', 'AI_INTERACTIVE_MAX_CONCURRENCY',
  'AI_INTERACTIVE_MAX_QUEUE', 'AI_INTERACTIVE_QUEUE_TIMEOUT_MS', 'WORKER_DB_POOL_MAX',
  'WORKER_LOCAL_CONCURRENCY', 'PLATFORM_DB_POOL_MAX',
  'AUTH_ACCESS_MAIL_WORKER_ENABLED', 'AUTH_ACCESS_MAIL_DATABASE_URL', 'AUTH_ACCESS_DELIVERY_KEYRING_JSON',
  'AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID', 'AUTH_MAIL_ENABLED', 'AUTH_MAIL_HOST', 'AUTH_MAIL_PORT',
  'AUTH_MAIL_USER', 'AUTH_MAIL_PASSWORD', 'AUTH_MAIL_FROM', 'AUTH_MAIL_TLS_SERVERNAME', 'AUTH_MAIL_TLS_CA_PEM',
  'AUTH_MAIL_CONNECTION_TIMEOUT_MS', 'AUTH_MAIL_GREETING_TIMEOUT_MS', 'AUTH_MAIL_SOCKET_TIMEOUT_MS'
]);

function validatePlatformUrl(connectionString, settingName = 'DATABASE_URL') {
  let url;
  try { url = new URL(connectionString || ''); } catch { throw new Error(`${settingName} local no está definida o no es válida.`); }
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || url.hostname !== DB_HOST
      || ![DB_PORT,'5433'].includes(url.port || DB_PORT)
      || url.pathname !== `/${DB_NAME}`
      || !url.username
      || !url.password
      || url.search
      || url.hash) {
    throw new Error(`${settingName} debe apuntar a la DB local ${DB_NAME} en ${DB_HOST}:5432 o a la instancia aislada :5433; no se admite una DB remota ni de prueba.`);
  }
  return { host: DB_HOST, port: Number(url.port||DB_PORT), database: DB_NAME };
}

function loadLocalConfig({ root = ROOT, env = process.env } = {}) {
  const file = path.join(root, '.env');
  if (!fs.existsSync(file) && !env.DATABASE_URL) throw new Error('Configura DATABASE_URL en .env local o en el entorno con destino plataforma_pedagogica.');
  const config = fs.existsSync(file) ? dotenv.parse(fs.readFileSync(file)) : {};
  for (const name of LOCAL_CONFIG_KEYS) {
    if (env[name] !== undefined) config[name] = env[name];
  }
  validatePlatformUrl(config.DATABASE_URL);
  for (const name of ['APP_DATABASE_URL','MIGRATION_DATABASE_URL','PG_BOSS_DATABASE_URL']) {
    if (config[name]) validatePlatformUrl(config[name]);
  }
  return config;
}

function processEnvironment(config, requestedAiMode = process.env.ANDINA_AI_MODE) {
  const aiMode = requestedAiMode === 'live' ? 'live' : 'simulated';
  const runtimeDatabaseUrl = config.APP_DATABASE_URL || config.DATABASE_URL;
  if (aiMode === 'live' && !config.OPENAI_API_KEY && !config.GEMINI_API_KEY && !config.DEEPSEEK_API_KEY) {
    throw new Error('ANDINA_AI_MODE=live requiere una clave local de proveedor; no se imprime ni se guarda aquí.');
  }
  const localAuthAccessKeys = localAuthAccessKeyConfig(config);
  return {
    ...process.env,
    NODE_ENV: 'development',
    HOST: API_HOST,
    PORT: API_PORT,
    DATABASE_URL: runtimeDatabaseUrl,
    APP_DATABASE_URL: config.APP_DATABASE_URL || undefined,
    PG_BOSS_DATABASE_URL: undefined,
    PG_BOSS_SCHEMA: undefined,
    PG_BOSS_CREATE_SCHEMA: undefined,
    MIGRATION_DATABASE_URL: undefined,
    ANDINA_DEMO_DATABASE_URL: config.DATABASE_URL,
    DEFAULT_TENANT_ID: 'inst_andina',
    AUTH_MODE: 'local',
    ENABLE_DEMO_ENDPOINTS: 'false',
    AI_MODE: aiMode,
    JWT_SECRET: config.JWT_SECRET,
    SESSION_SECRET: config.SESSION_SECRET,
    APP_KEK: config.APP_KEK,
    AUTH_ACCESS_DISCOVERY_ENABLED: config.AUTH_ACCESS_DISCOVERY_ENABLED || 'false',
    PUBLIC_AUTH_ORIGIN: config.PUBLIC_AUTH_ORIGIN || '',
    AUTH_ACCESS_HMAC_KEYS_JSON: localAuthAccessKeys.AUTH_ACCESS_HMAC_KEYS_JSON,
    AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: localAuthAccessKeys.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID,
    AUTH_ACCESS_LIMITS_JSON: config.AUTH_ACCESS_LIMITS_JSON || '',
    AUTH_ACCESS_MAIL_WORKER_ENABLED: 'false',
    AUTH_ACCESS_MAIL_DATABASE_URL: '',
    AUTH_ACCESS_DELIVERY_KEYRING_JSON: '',
    AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID: '',
    AUTH_MAIL_READY: String(authMailReady(config)),
    AUTH_MAIL_ENABLED: '', AUTH_MAIL_HOST: '', AUTH_MAIL_PORT: '', AUTH_MAIL_USER: '', AUTH_MAIL_PASSWORD: '',
    AUTH_MAIL_FROM: '', AUTH_MAIL_TLS_SERVERNAME: '', AUTH_MAIL_TLS_CA_PEM: '',
    AUTH_MAIL_CONNECTION_TIMEOUT_MS: '', AUTH_MAIL_GREETING_TIMEOUT_MS: '', AUTH_MAIL_SOCKET_TIMEOUT_MS: '',
    ALLOWED_ORIGINS: config.ALLOWED_ORIGINS || `http://${API_HOST}:${API_PORT},http://localhost:${API_PORT}`,
    DB_POOL_MAX: config.DB_POOL_MAX || '12',
    STUDENT_INTERACTION_POOL_MAX: config.STUDENT_INTERACTION_POOL_MAX || '2',
    PG_BOSS_POOL_MAX: config.PG_BOSS_POOL_MAX || '2',
    AI_INTERACTIVE_MAX_CONCURRENCY: config.AI_INTERACTIVE_MAX_CONCURRENCY || '8',
    AI_INTERACTIVE_MAX_QUEUE: config.AI_INTERACTIVE_MAX_QUEUE || '40',
    AI_INTERACTIVE_QUEUE_TIMEOUT_MS: config.AI_INTERACTIVE_QUEUE_TIMEOUT_MS || '90000',
    DB_TIMEOUT_MS: config.DB_TIMEOUT_MS || '5000',
    KNOWLEDGE_HYBRID_ENABLED:config.KNOWLEDGE_HYBRID_ENABLED||'false',
    DANIELA_EMBEDDING_SECRET:config.DANIELA_EMBEDDING_SECRET||'',
    DANIELA_EMBEDDING_MODEL_DIR:config.DANIELA_EMBEDDING_MODEL_DIR||'',
    DANIELA_EMBEDDING_PORT:config.DANIELA_EMBEDDING_PORT||'8766',
    OPENAI_API_KEY: aiMode === 'live' ? config.OPENAI_API_KEY || '' : '',
    GEMINI_API_KEY: aiMode === 'live' ? config.GEMINI_API_KEY || '' : '',
    DEEPSEEK_API_KEY: aiMode === 'live' ? config.DEEPSEEK_API_KEY || '' : '',
    S3_ENDPOINT: '', S3_ACCESS_KEY: '', S3_SECRET_KEY: '', SMTP_USER: '', SMTP_PASSWORD: ''
  };
}

function localAuthAccessKeyConfig(config = {}) {
  const keyring = config.AUTH_ACCESS_HMAC_KEYS_JSON || '';
  const active = config.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID || '';
  if (keyring || active) {
    if (!keyring || !active) throw new Error('AUTH_ACCESS_HMAC_KEYS_JSON y AUTH_ACCESS_HMAC_ACTIVE_KEY_ID deben configurarse juntos.');
    return { AUTH_ACCESS_HMAC_KEYS_JSON: keyring, AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: active };
  }
  if (config.AUTH_ACCESS_DISCOVERY_ENABLED === 'true') {
    throw new Error('El acceso por correo local requiere un keyring HMAC explícito y PUBLIC_AUTH_ORIGIN.');
  }
  // Local-only, domain-separated from the application encryption key. Production
  // receives its independently managed keyring from Azure Key Vault.
  const localKek = config.APP_KEK || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const key = crypto.createHmac('sha256', Buffer.from(localKek, 'utf8'))
    .update('daniela-local-auth-access-rate-limit-v1').digest('hex');
  return { AUTH_ACCESS_HMAC_KEYS_JSON: JSON.stringify({ local_dev_v1: key }), AUTH_ACCESS_HMAC_ACTIVE_KEY_ID: 'local_dev_v1' };
}

function authMailReady(config = {}) {
  return config.AUTH_ACCESS_MAIL_WORKER_ENABLED === 'true' && config.AUTH_ACCESS_DISCOVERY_ENABLED === 'true' &&
    Boolean(config.PUBLIC_AUTH_ORIGIN && config.AUTH_ACCESS_HMAC_KEYS_JSON && config.AUTH_ACCESS_HMAC_ACTIVE_KEY_ID &&
      config.AUTH_ACCESS_MAIL_DATABASE_URL && config.AUTH_ACCESS_DELIVERY_KEYRING_JSON && config.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID &&
      config.AUTH_MAIL_ENABLED === 'true' && config.AUTH_MAIL_HOST && config.AUTH_MAIL_PORT && config.AUTH_MAIL_USER &&
      config.AUTH_MAIL_PASSWORD && config.AUTH_MAIL_FROM);
}

function assertLivePurposeQuotaConfig(aiMode, purposeQuotaLimits) {
  if (aiMode !== 'live') return;
  const required = ['AUTHORING', 'TEACHER_TESTING'];
  const validLimit = limit => limit && Number.isFinite(Number(limit.monthlyTokenLimit)) && Number(limit.monthlyTokenLimit) > 0
    && Number.isFinite(Number(limit.monthlyBudgetUsd)) && Number(limit.monthlyBudgetUsd) > 0
    && Number.isFinite(Number(limit.dailyTokensPerUser)) && Number(limit.dailyTokensPerUser) > 0;
  const missing = required.filter(purpose => !validLimit(purposeQuotaLimits?.[purpose]));
  if (missing.length) {
    throw new Error(`ANDINA_AI_MODE=live requiere límites completos y positivos para ${missing.join(', ')} en purpose_quota_limits. No se inició API ni worker.`);
  }
}

function resolveMigrationDatabaseUrl(config={}) {
  return config.MIGRATION_DATABASE_URL || config.DATABASE_URL;
}

async function readTenantPurposeQuotaLimits(connectionString) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 4000, statement_timeout: 5000 });
  await client.connect();
  try {
    await client.query('BEGIN TRANSACTION READ ONLY');
    await client.query("SELECT set_config('app.tenant_id', $1, true)", ['inst_andina']);
    const result = await client.query('SELECT purpose_quota_limits FROM tenant_ai_configs WHERE tenant_id=$1', ['inst_andina']);
    if (!result.rows.length) throw new Error('Falta la configuración de IA de Universidad Andina. No se inició API ni worker.');
    const limits = result.rows[0].purpose_quota_limits;
    return typeof limits === 'string' ? JSON.parse(limits || '{}') : limits || {};
  } finally {
    await client.query('ROLLBACK').catch(() => {});
    await client.end();
  }
}

function writePublicClientConfig(outputDir = path.join(ROOT, 'dist')) {
  fs.mkdirSync(outputDir, { recursive: true });
  const publicConfig = { authMode: 'local', tenantId: 'inst_andina',
    timeoutProfiles: { aiInteractiveMs: 120000, aiMinimumMs: 45000 } };
  fs.writeFileSync(path.join(outputDir, 'config.json'), `${JSON.stringify(publicConfig, null, 2)}\n`, 'utf8');
  return publicConfig;
}

function assertPortFree(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', (error) => reject(new Error(`El puerto local ${port} ya está ocupado (${error.code}).`)));
    server.listen(Number(port), API_HOST, () => server.close((error) => error ? reject(error) : resolve()));
  });
}

async function platformControlReady(apiOrigin, platformOrigin, fetchImpl = fetch) {
  try {
    const health = await fetchImpl(`${platformOrigin}/readyz`, { signal: AbortSignal.timeout(1200) });
    if (!health.ok || (await health.json()).status !== 'READY') return false;
    // /me must be reachable through the public same-origin proxy. An unauthenticated
    // 401 is the expected result and proves the handler is mounted without logging in.
    const routed = await fetchImpl(`${apiOrigin}/api/v1/platform/auth/me`, { signal: AbortSignal.timeout(1200) });
    return routed.status === 200 || routed.status === 401;
  } catch {
    return false;
  }
}

function localServicePlan(config={}) {
  // The institutional dispatcher discovers active tenants. Notification, LTI,
  // and platform-probe events stay outside this explicit low-side-effect allowlist.
  const hasPlatformUrl=Boolean(config.PLATFORM_DATABASE_URL),hasPlatformSecret=Boolean(config.PLATFORM_JWT_SECRET);
  if(hasPlatformUrl!==hasPlatformSecret)throw new Error('PLATFORM_DATABASE_URL y PLATFORM_JWT_SECRET deben configurarse juntos para habilitar la administración global local.');
  const platformHost=config.PLATFORM_HOST||'127.0.0.1',platformPort=config.PLATFORM_PORT||'3001';
  const mailReady=authMailReady(config);
  if(hasPlatformUrl&&!['127.0.0.1','localhost'].includes(platformHost))throw new Error('La API de plataforma local debe enlazarse solo a loopback.');
  const runtimeDatabaseUrl=config.APP_DATABASE_URL||config.DATABASE_URL;
  const workerEvents=['evaluate_evidence','authoring_generation','document_ingestion','curriculum_import','reinforcement_validation_ready','roster_import','academic_rollover'];
  if(config.KNOWLEDGE_HYBRID_ENABLED==='true')workerEvents.push('knowledge_embedding');
  const authoringWorkerEnv={OUTBOX_EVENT_TYPES:workerEvents.join(','),OUTBOX_QUEUE_PREFIX:'andina_authoring_',
    DB_POOL_MAX:config.WORKER_DB_POOL_MAX||'4',PG_BOSS_POOL_MAX:config.PG_BOSS_POOL_MAX||'2',WORKER_LOCAL_CONCURRENCY:config.WORKER_LOCAL_CONCURRENCY||'2',
    OUTBOX_TENANTS_PER_SCAN:'25',OUTBOX_BATCH_SIZE:'10',OUTBOX_POLL_INTERVAL_MS:'3000',PLATFORM_DATABASE_URL:'',PLATFORM_JWT_SECRET:''};
  Object.assign(authoringWorkerEnv,{AUTH_ACCESS_DISCOVERY_ENABLED:'false',PUBLIC_AUTH_ORIGIN:'',AUTH_ACCESS_HMAC_KEYS_JSON:'',
    AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'',AUTH_ACCESS_LIMITS_JSON:'',AUTH_ACCESS_MAIL_WORKER_ENABLED:'false',
    AUTH_ACCESS_MAIL_DATABASE_URL:'',AUTH_ACCESS_DELIVERY_KEYRING_JSON:'',AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID:'',
    AUTH_MAIL_READY:'false',AUTH_MAIL_ENABLED:'',AUTH_MAIL_HOST:'',AUTH_MAIL_PORT:'',AUTH_MAIL_USER:'',AUTH_MAIL_PASSWORD:'',AUTH_MAIL_FROM:''});
  authoringWorkerEnv.PG_BOSS_SCHEMA=config.PG_BOSS_SCHEMA||undefined;
  if(config.APP_DATABASE_URL)authoringWorkerEnv.APP_DATABASE_URL=config.APP_DATABASE_URL;
  if(config.PG_BOSS_DATABASE_URL||runtimeDatabaseUrl)authoringWorkerEnv.PG_BOSS_DATABASE_URL=config.PG_BOSS_DATABASE_URL||runtimeDatabaseUrl;
  if(config.PG_BOSS_SCHEMA)authoringWorkerEnv.PG_BOSS_SCHEMA=config.PG_BOSS_SCHEMA;
  authoringWorkerEnv.PG_BOSS_CREATE_SCHEMA=config.PG_BOSS_DATABASE_URL?'false':'true';
  const services=[
    {name:'api',entry:'apps/api/src/server.ts',env:{APP_DATABASE_URL:config.APP_DATABASE_URL||undefined,PG_BOSS_DATABASE_URL:undefined,PG_BOSS_SCHEMA:undefined,PG_BOSS_CREATE_SCHEMA:undefined,MIGRATION_DATABASE_URL:undefined,PLATFORM_DATABASE_URL:'',PLATFORM_JWT_SECRET:'',PLATFORM_API_PROXY_TARGET:hasPlatformUrl?`http://${platformHost}:${platformPort}`:'',AUTH_ACCESS_DELIVERY_KEYRING_JSON:mailReady?config.AUTH_ACCESS_DELIVERY_KEYRING_JSON:'',AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID:mailReady?config.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID:'',AUTH_MAIL_READY:String(mailReady)}},
    {name:'authoring-worker',entry:'apps/api/src/jobs/worker-main.ts',env:authoringWorkerEnv}
  ];
  if(config.AUTH_ACCESS_MAIL_WORKER_ENABLED==='true'){
    const mailDatabase=validatePlatformUrl(config.AUTH_ACCESS_MAIL_DATABASE_URL,'AUTH_ACCESS_MAIL_DATABASE_URL');
    const mailUrl=new URL(config.AUTH_ACCESS_MAIL_DATABASE_URL);
    if(decodeURIComponent(mailUrl.username)!=='auth_mail_executor_login')throw new Error('AUTH_ACCESS_MAIL_DATABASE_URL debe usar auth_mail_executor_login.');
    if(config.AUTH_MAIL_ENABLED&&!['true','false'].includes(config.AUTH_MAIL_ENABLED))throw new Error('AUTH_MAIL_ENABLED debe ser true o false.');
    const sendEnabled=config.AUTH_MAIL_ENABLED==='true';
    if(sendEnabled){
      if(config.AUTH_ACCESS_DISCOVERY_ENABLED!=='true')throw new Error('El envío de correo requiere AUTH_ACCESS_DISCOVERY_ENABLED=true.');
      if(!config.AUTH_ACCESS_DELIVERY_KEYRING_JSON||!config.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID)throw new Error('Configura el keyring dedicado de entrega de correo.');
      if(!config.AUTH_MAIL_HOST||!config.AUTH_MAIL_PORT||!config.AUTH_MAIL_USER||!config.AUTH_MAIL_PASSWORD||!config.AUTH_MAIL_FROM)
        throw new Error('Configura el transporte AUTH_MAIL antes de habilitar el envío.');
    }
    const mailWorkerEnv={
      NODE_ENV:'development',AUTH_ACCESS_DISCOVERY_ENABLED:config.AUTH_ACCESS_DISCOVERY_ENABLED||'false',AUTH_ACCESS_MAIL_WORKER_ENABLED:'true',
      AUTH_ACCESS_MAIL_DATABASE_URL:config.AUTH_ACCESS_MAIL_DATABASE_URL,
      AUTH_ACCESS_DELIVERY_KEYRING_JSON:sendEnabled?config.AUTH_ACCESS_DELIVERY_KEYRING_JSON:'',
      AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID:sendEnabled?config.AUTH_ACCESS_DELIVERY_ACTIVE_KEY_ID:'',
      AUTH_MAIL_ENABLED:sendEnabled?'true':'false',AUTH_MAIL_HOST:sendEnabled?config.AUTH_MAIL_HOST:'',AUTH_MAIL_PORT:sendEnabled?config.AUTH_MAIL_PORT:'',
      AUTH_MAIL_USER:sendEnabled?config.AUTH_MAIL_USER:'',AUTH_MAIL_PASSWORD:sendEnabled?config.AUTH_MAIL_PASSWORD:'',AUTH_MAIL_FROM:sendEnabled?config.AUTH_MAIL_FROM:'',
      AUTH_MAIL_TLS_SERVERNAME:sendEnabled?(config.AUTH_MAIL_TLS_SERVERNAME||undefined):'',AUTH_MAIL_TLS_CA_PEM:sendEnabled?(config.AUTH_MAIL_TLS_CA_PEM||undefined):'',
      AUTH_MAIL_CONNECTION_TIMEOUT_MS:sendEnabled?(config.AUTH_MAIL_CONNECTION_TIMEOUT_MS||undefined):'',
      AUTH_MAIL_GREETING_TIMEOUT_MS:sendEnabled?(config.AUTH_MAIL_GREETING_TIMEOUT_MS||undefined):'',
      AUTH_MAIL_SOCKET_TIMEOUT_MS:sendEnabled?(config.AUTH_MAIL_SOCKET_TIMEOUT_MS||undefined):'',
      DATABASE_URL:'',APP_DATABASE_URL:'',PG_BOSS_DATABASE_URL:'',MIGRATION_DATABASE_URL:'',
      JWT_SECRET:'',SESSION_SECRET:'',APP_KEK:'',OPENAI_API_KEY:'',GEMINI_API_KEY:'',DEEPSEEK_API_KEY:'',
      AUTH_ACCESS_HMAC_KEYS_JSON:'',AUTH_ACCESS_HMAC_ACTIVE_KEY_ID:'',PUBLIC_AUTH_ORIGIN:'',
      SMTP_USER:'',SMTP_PASSWORD:''
    };
    if(mailDatabase.database!=='plataforma_pedagogica')throw new Error('El worker AUTH local debe permanecer en la base de plataforma validada.');
    services.push({name:'auth-mail-worker',entry:'apps/api/src/jobs/auth-access-mail-worker-main.ts',env:mailWorkerEnv});
  }
  if(hasPlatformUrl){
    validatePlatformUrl(config.PLATFORM_DATABASE_URL);
    const host=platformHost,controlSchema=config.PLATFORM_CONTROL_SCHEMA||'platform_control';
    if(!/^[a-z_][a-z0-9_]{0,62}$/.test(controlSchema))throw new Error('PLATFORM_CONTROL_SCHEMA no es válido.');
    services.push({name:'platform-api',entry:'apps/api/src/platform-server.ts',env:{DATABASE_URL:'',APP_DATABASE_URL:undefined,PG_BOSS_DATABASE_URL:undefined,MIGRATION_DATABASE_URL:undefined,JWT_SECRET:'',SESSION_SECRET:'',OPENAI_API_KEY:'',GEMINI_API_KEY:'',DEEPSEEK_API_KEY:'',PLATFORM_DATABASE_URL:config.PLATFORM_DATABASE_URL,
      PLATFORM_JWT_SECRET:config.PLATFORM_JWT_SECRET,PLATFORM_CONTROL_SCHEMA:controlSchema,PLATFORM_DB_POOL_MAX:config.PLATFORM_DB_POOL_MAX||'1',PLATFORM_HOST:host,
      PLATFORM_PORT:platformPort,PLATFORM_ALLOWED_ORIGINS:config.PLATFORM_ALLOWED_ORIGINS||'http://localhost:5173,http://127.0.0.1:5173,http://localhost:3000,http://127.0.0.1:3000',
      PLATFORM_COOKIE_SECURE:config.PLATFORM_COOKIE_SECURE||'false',AUTH_MAIL_READY:String(mailReady)}});
    const probeEnv={PLATFORM_PROBE_WORKER:'true',PLATFORM_DATABASE_URL:'',PLATFORM_JWT_SECRET:'',PLATFORM_CONTROL_SCHEMA:controlSchema,PG_BOSS_SCHEMA:config.PG_BOSS_SCHEMA||undefined,
      DB_POOL_MAX:'1',PG_BOSS_POOL_MAX:config.PG_BOSS_POOL_MAX||'2',WORKER_LOCAL_CONCURRENCY:'2',OUTBOX_BATCH_SIZE:'10',OUTBOX_POLL_INTERVAL_MS:'3000',
      OUTBOX_EVENT_TYPES:'platform_ai_connection_probe',OUTBOX_QUEUE_PREFIX:'andina_platform_'};
    if(runtimeDatabaseUrl)probeEnv.DATABASE_URL=runtimeDatabaseUrl;
    if(config.APP_DATABASE_URL)probeEnv.APP_DATABASE_URL=config.APP_DATABASE_URL;
    if(config.PG_BOSS_DATABASE_URL||runtimeDatabaseUrl)probeEnv.PG_BOSS_DATABASE_URL=config.PG_BOSS_DATABASE_URL||runtimeDatabaseUrl;
    if(config.PG_BOSS_SCHEMA)probeEnv.PG_BOSS_SCHEMA=config.PG_BOSS_SCHEMA;
    probeEnv.PG_BOSS_CREATE_SCHEMA=config.PG_BOSS_DATABASE_URL?'false':'true';
    services.push({name:'platform-probe-worker',entry:'apps/api/src/jobs/worker-main.ts',env:probeEnv});
  }
  if(config.KNOWLEDGE_HYBRID_ENABLED==='true')services.push({name:'embeddings',entry:'scripts/embeddings/server.py',command:config.DANIELA_EMBEDDING_PYTHON});
  return services;
}

async function verifyDatabase(connectionString) {
  const client = new Client({ connectionString, connectionTimeoutMillis: 4000, statement_timeout: 5000 });
  await client.connect();
  try {
    const result = await client.query('SELECT current_database() AS database, current_user AS username');
    if (result.rows[0].database !== DB_NAME) throw new Error('La conexión no apunta a plataforma_pedagogica.');
    return { database: DB_NAME, connected: true };
  } finally { await client.end(); }
}

async function migrate() {
  const config = loadLocalConfig();
  const target = validatePlatformUrl(config.DATABASE_URL);
  await runMigrations(resolveMigrationDatabaseUrl(config));
  console.log(JSON.stringify({ migrated: true, target }));
}

async function status() {
  const config = loadLocalConfig();
  const db = await verifyDatabase(config.APP_DATABASE_URL || config.DATABASE_URL);
  let api = 'not-ready';
  try {
    const response = await fetch(`http://${API_HOST}:${API_PORT}/readyz`, { signal: AbortSignal.timeout(2000) });
    if (response.ok) api = 'ready';
  } catch { /* Se informa el estado observado sin iniciar servicios. */ }
  console.log(JSON.stringify({ database: db.database, databaseReady: db.connected, api, worker: 'configured-to-start-with-demo-local' }));
  if (api !== 'ready') process.exitCode = 1;
}

async function start() {
  const config = loadLocalConfig();
  if(validatePlatformUrl(config.DATABASE_URL).port===5433&&config.DANIELA_PG_BIN&&config.DANIELA_PG_DATA){
    try{await verifyDatabase(config.DATABASE_URL);}catch{
      if(!fs.existsSync(path.join(config.DANIELA_PG_DATA,'PG_VERSION')))throw new Error('No se encontró la instancia aislada restaurada de Daniela.');
      const result=spawnSync(path.join(config.DANIELA_PG_BIN,'pg_ctl.exe'),['start','-D',config.DANIELA_PG_DATA,'-l',path.join(path.dirname(config.DANIELA_PG_DATA),'postgres.log'),'-w','-t','30'],{windowsHide:true,encoding:'utf8'});
      if(result.status!==0)throw new Error('No se pudo iniciar PostgreSQL aislado. Revisa su registro local.');
    }
  }
  const runtimeDatabaseUrl = config.APP_DATABASE_URL || config.DATABASE_URL;
  await verifyDatabase(runtimeDatabaseUrl);
  const env = processEnvironment(config, process.env.ANDINA_AI_MODE ?? config.ANDINA_AI_MODE ?? config.AI_MODE);
  if (env.AI_MODE === 'live') {
    const purposeQuotaLimits = await readTenantPurposeQuotaLimits(runtimeDatabaseUrl);
    assertLivePurposeQuotaConfig(env.AI_MODE, purposeQuotaLimits);
  }
  if (!fs.existsSync(path.join(ROOT, 'dist', 'index.html'))) throw new Error('Falta dist/index.html; ejecuta `npm run build:web`.');
  writePublicClientConfig();
  await assertPortFree(API_PORT);
  const tsx = require.resolve('tsx/cli');
  const services=localServicePlan(config);
  const platformEnabled=services.some(service=>service.name==='platform-api');
  const platformPort=Number(config.PLATFORM_PORT||3001);
  if(platformEnabled){if(!Number.isInteger(platformPort)||platformPort<1||platformPort>65535)throw new Error('PLATFORM_PORT local no es válido.');await assertPortFree(platformPort);}
  if(config.KNOWLEDGE_HYBRID_ENABLED==='true'){
    if(!config.DANIELA_EMBEDDING_PYTHON||!fs.existsSync(config.DANIELA_EMBEDDING_PYTHON))throw new Error('Falta el entorno local de embeddings.');
    await assertPortFree(config.DANIELA_EMBEDDING_PORT||8766);
  }
  const children = services.map(({ entry,env:serviceEnv,command }) => {
    const childEnv={...env,...serviceEnv};
    for(const [name,value] of Object.entries(childEnv))if(value===undefined)delete childEnv[name];
    return spawn(command||process.execPath, command?[entry]:[tsx, entry], { cwd: ROOT, env:childEnv, stdio: 'inherit', windowsHide: true });
  });
  let stopping = false;
  const stopChildren = () => { stopping = true; for (const child of children) if (!child.killed) child.kill(); };
  const stopped = new Promise((resolve, reject) => {
    for (const child of children) {
      child.once('error', (error) => { stopChildren(); reject(error); });
      child.once('exit', (code) => {
        if (!stopping) {
          stopChildren();
          if (code && code !== 0) reject(new Error(`Servicio local terminó con código ${code}.`));
          else resolve();
        }
      });
    }
    process.once('SIGINT', stopChildren);
    process.once('SIGTERM', stopChildren);
  });

  const deadline = Date.now() + 45000;
  let ready = false;
  while (Date.now() < deadline && !stopping) {
    try {
      const response = await fetch(`http://${API_HOST}:${API_PORT}/readyz`, { signal: AbortSignal.timeout(1200) });
      if (response.ok) {
        ready = true;
        if(platformEnabled){
          ready=await platformControlReady(`http://${API_HOST}:${API_PORT}`,`http://127.0.0.1:${platformPort}`);
        }
        if(config.KNOWLEDGE_HYBRID_ENABLED==='true'){
          const semantic=await fetch(`http://127.0.0.1:${config.DANIELA_EMBEDDING_PORT||8766}/health`,{signal:AbortSignal.timeout(1200)});
          ready=ready&&semantic.ok&&(await semantic.json()).ready===true;
        }
      }
      if (ready) break;
    } catch { /* API todavía está inicializando. */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!ready) {
    stopChildren();
    await stopped.catch(() => {});
    throw new Error('La API local debe alcanzar /readyz en 45 segundos.');
  }
  console.log(`API/SPA local lista: http://${API_HOST}:${API_PORT}; administración global=${platformEnabled?'activa en http://localhost:'+API_PORT+'/platform-admin.html (API aislada en loopback:'+platformPort+')':'no configurada'}; IA_MODE=${env.AI_MODE}; búsqueda semántica=${config.KNOWLEDGE_HYBRID_ENABLED==='true'}; Ctrl+C detiene los servicios.`);
  await stopped;
}

async function main() {
  const command = process.argv[2] || 'status';
  if (command === 'migrate') return migrate();
  if (command === 'status') return status();
  if (command === 'start') return start();
  throw new Error('Comando válido: migrate | status | start. El servicio PostgreSQL compartido no se detiene aquí.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[andina-local] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { validatePlatformUrl, loadLocalConfig, processEnvironment, localAuthAccessKeyConfig, authMailReady, assertLivePurposeQuotaConfig, resolveMigrationDatabaseUrl, readTenantPurposeQuotaLimits, localServicePlan, platformControlReady, writePublicClientConfig };
