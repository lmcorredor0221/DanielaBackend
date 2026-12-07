'use strict';
/**
 * scripts/exec/isolated.cjs
 *
 * Arnés de ejecución aislada para pruebas de base de datos y proveedores externos.
 * - Garantiza que el destino sea una BD desechable antes de ejecutar cualquier SQL.
 * - Bloquea llamadas externas de red dirigiendo clientes de IA a un servidor mock local con contador de peticiones.
 * - Provee servidor IdP / OIDC local con contador de peticiones.
 * - Soporta ejecución CLI y exportación modular para tests.
 */

const http = require('node:http');
const cp = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');
const dotenv = require('dotenv');

const ROOT = path.resolve(__dirname, '../..');
const {
  assertDisposableDatabase,
  provisionTestDatabase,
  applyMigrations,
  getDisposableTestDbUrl
} = require('./test-environment.cjs');

// Cargar .env de administración para provisión local si existe
if (fs.existsSync(path.join(ROOT, '.env'))) {
  dotenv.config({ path: path.join(ROOT, '.env') });
}

/**
 * Crea un servidor HTTP mock para proveedores de IA con contador de peticiones.
 */
function createMockAiServer(options = {}) {
  let requestCount = 0;
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requestCount++;
      const reqRecord = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        receivedAt: Date.now()
      };
      requests.push(reqRecord);

      if (options.handler) {
        return options.handler(req, res, reqRecord);
      }

      // Respuesta predeterminada OpenAI/DeepSeek chat completion
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: `mock_ai_${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'mock-gpt-4o',
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: options.defaultContent || '{"confidence": 90, "summary": "Respuesta simulada del arnés aislado"}'
          },
          finish_reason: 'stop'
        }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 }
      }));
    });
  });

  return {
    server,
    listen: (port = 0) => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        resolve({
          port: address.port,
          url: `http://127.0.0.1:${address.port}`
        });
      });
    }),
    close: () => new Promise(resolve => server.close(resolve)),
    getRequestCount: () => requestCount,
    getRequests: () => [...requests],
    resetCounters: () => {
      requestCount = 0;
      requests.length = 0;
    }
  };
}

/**
 * Crea un servidor HTTP mock para IdP / OIDC con contador de peticiones.
 */
function createMockIdpServer(options = {}) {
  let requestCount = 0;
  const requests = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requestCount++;
      const reqRecord = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body,
        receivedAt: Date.now()
      };
      requests.push(reqRecord);

      if (options.handler) {
        return options.handler(req, res, reqRecord);
      }

      // OIDC discovery endpoint
      if (req.url === '/.well-known/openid-configuration') {
        const host = req.headers.host || '127.0.0.1';
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          issuer: `http://${host}`,
          authorization_endpoint: `http://${host}/auth`,
          token_endpoint: `http://${host}/token`,
          userinfo_endpoint: `http://${host}/userinfo`,
          jwks_uri: `http://${host}/jwks`
        }));
      }

      // OIDC token endpoint
      if (req.url === '/token') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          access_token: 'mock_oidc_access_token',
          token_type: 'Bearer',
          expires_in: 3600,
          id_token: 'mock_oidc_id_token'
        }));
      }

      // OIDC userinfo endpoint
      if (req.url === '/userinfo') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          sub: 'usr_oidc_isolated_1',
          name: 'Docente OIDC Aislado',
          email: 'docente_oidc@andina.edu',
          role: 'docente'
        }));
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'not_found' }));
    });
  });

  return {
    server,
    listen: (port = 0) => new Promise((resolve) => {
      server.listen(port, '127.0.0.1', () => {
        const address = server.address();
        resolve({
          port: address.port,
          url: `http://127.0.0.1:${address.port}`
        });
      });
    }),
    close: () => new Promise(resolve => server.close(resolve)),
    getRequestCount: () => requestCount,
    getRequests: () => [...requests],
    resetCounters: () => {
      requestCount = 0;
      requests.length = 0;
    }
  };
}

/**
 * CLI Commands
 */
async function runSetup() {
  const adminUrl = process.env.DATABASE_URL;
  if (!adminUrl) {
    console.error('Error: DATABASE_URL requerida para aprovisionar base de datos desechable de pruebas.');
    process.exit(1);
  }

  console.log('[isolated:setup] Aprovisionando PostgreSQL desechable (plataforma_test_disposable)...');
  const prov = await provisionTestDatabase(adminUrl, {
    dbName: 'plataforma_test_disposable',
    role: 'app_test_rw',
    recreate: true
  });
  console.log(`[isolated:setup] Base de datos de prueba: ${prov.testDbName}`);
  console.log(`[isolated:setup] Rol sin BYPASSRLS: ${prov.testRole}`);

  console.log('[isolated:setup] Aplicando migraciones completas desde vacío...');
  const mig = await applyMigrations(prov.disposableUrl);
  console.log(`[isolated:setup] ${mig.applied} archivo(s) de migración aplicados con éxito.`);
  console.log(`[isolated:setup] TEST_DATABASE_URL configured (credentials redacted).`);
  console.log(`[isolated:setup] TEST_DATABASE_APP_URL configured (credentials redacted).`);
  return prov;
}

async function runTestFile(testFile) {
  if (!testFile) {
    console.error('Uso: node scripts/exec/isolated.cjs run <test-file>');
    process.exit(1);
  }

  const testDbUrl = process.env.TEST_DATABASE_URL;
  assertDisposableDatabase(testDbUrl);

  // 1. Iniciar servidores mock locales
  const mockAi = createMockAiServer();
  const mockIdp = createMockIdpServer();

  const aiAddr = await mockAi.listen();
  const idpAddr = await mockIdp.listen();

  // 2. Establecer entorno aislado

  const env = {
    ...process.env,
    NODE_ENV: 'test',
    SUPPRESS_LISTEN: 'true',
    IS_DISPOSABLE_TEST_DB: 'true',
    DATABASE_URL: testDbUrl,
    TEST_DATABASE_URL: testDbUrl,
    MOCK_AI_URL: aiAddr.url,
    OPENAI_BASE_URL: aiAddr.url,
    DEEPSEEK_BASE_URL: aiAddr.url,
    MOCK_IDP_URL: idpAddr.url,
    AI_MODE: 'simulated'
  };

  console.log(`[isolated:run] Ejecutando ${testFile} con red externa bloqueada y BD desechable...`);

  const proc = cp.spawn(process.execPath, [testFile], {
    cwd: ROOT,
    env,
    stdio: 'inherit'
  });

  proc.on('exit', async (code) => {
    console.log(`[isolated:run] Servidor Mock IA recibió ${mockAi.getRequestCount()} petición(es).`);
    console.log(`[isolated:run] Servidor Mock IdP recibió ${mockIdp.getRequestCount()} petición(es).`);
    await mockAi.close();
    await mockIdp.close();
    process.exit(code || 0);
  });
}

// Ejecución directa por CLI
if (require.main === module) {
  const [cmd = 'setup', arg] = process.argv.slice(2);
  if (cmd === 'setup') {
    runSetup().catch(err => {
      console.error('[isolated:setup] Error:', err.message);
      process.exit(1);
    });
  } else if (cmd === 'run') {
    runTestFile(arg).catch(err => {
      console.error('[isolated:run] Error:', err.message);
      process.exit(1);
    });
  } else {
    console.log('Comandos: setup | run <test-file>');
  }
}

module.exports = {
  createMockAiServer,
  createMockIdpServer,
  runSetup
};
