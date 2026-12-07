import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { app } from '../dist/server.js';
import { closeDbPool } from '../dist/db/pool.js';
import { config } from '../dist/config.js';
import { ROUTES } from '../dist/routes/route-registry.js';
import { PilotEmailLinkVerifySchema } from '@plataforma/contracts';

test('T050 - Pruebas de Contrato OpenAPI 3.1.0 y Alias /api con Deprecation', async () => {
  const rootDir = path.resolve(process.cwd());
  const yamlPath = path.join(rootDir, 'docs', 'api', 'openapi.yaml');
  const jsonPath = path.join(rootDir, 'docs', 'api', 'openapi.json');

  // 1. Verificar existencia de los artefactos OpenAPI generados
  assert.ok(fs.existsSync(yamlPath), 'openapi.yaml debe existir en docs/api/');
  assert.ok(fs.existsSync(jsonPath), 'openapi.json debe existir en docs/api/');

  const jsonContent = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  assert.equal(jsonContent.openapi, '3.1.0');
  assert.ok(jsonContent.paths, 'El documento debe definir paths');

  // 2. Cada ruta del registro de la aplicación debe estar presente en OpenAPI
  assert.ok(ROUTES.length >= 25, `Se esperaban al menos 25 rutas registradas, encontradas ${ROUTES.length}`);

  for (const route of ROUTES) {
    const rawPath = route.fullPath || `/api/v1${route.path}`;
    const openApiPath = rawPath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
    const method = route.method.toLowerCase();

    assert.ok(
      jsonContent.paths[openApiPath],
      `La ruta canónica ${openApiPath} debe estar registrada en el documento OpenAPI`
    );

    const operation = jsonContent.paths[openApiPath][method];
    assert.ok(
      operation,
      `El método HTTP ${method.toUpperCase()} para ${openApiPath} debe estar definido en OpenAPI`
    );

    // Si la ruta no es pública, debe requerir BearerAuth
    if (route.permission !== 'public') {
      assert.ok(
        operation.security && operation.security.some((s) => s.BearerAuth),
        `La ruta protegida ${method.toUpperCase()} ${openApiPath} (${route.permission}) debe exigir seguridad BearerAuth`
      );
    }
  }

  // 3. Probar prefijo y alias con el modo local, sin abrir una sesión ni consultar tenants.
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const originalAuthMode = config.AUTH_MODE;
  config.AUTH_MODE = 'local'; // El contrato no necesita autenticar ni consultar un tenant.

  try {
    // A. Verificar ruta canónica sin crear una sesión ni consultar datos institucionales.
    const resV1 = await fetch(`${baseUrl}/api/v1/auth/demo-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'invalid-contract-role' })
    });
    assert.equal(resV1.status, 404);
    assert.equal(
      resV1.headers.get('deprecation'),
      null,
      'Las rutas canónicas bajo /api/v1 NO deben incluir cabecera Deprecation'
    );

    // B. Verificar alias y deprecación con el mismo payload inválido y sin efectos secundarios.
    const resAlias = await fetch(`${baseUrl}/api/auth/demo-login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'invalid-contract-role' })
    });
    assert.equal(resAlias.status, 404);
    assert.ok(
      resAlias.headers.get('deprecation')?.includes('deprecated'),
      'El alias temporal /api debe incluir la cabecera Deprecation'
    );
    assert.ok(
      resAlias.headers.get('link')?.includes('/api/v1'),
      'El alias temporal /api debe incluir cabecera Link rel="successor-version" hacia /api/v1'
    );

    // =========================================================================
    // 4. Fuzzing acotado a rutas de autenticación demo deshabilitadas: no DB ni IdP.
    // El fuzzing de ROUTES completo ejecutaba handlers públicos con dependencias externas.
    // =========================================================================
    const fuzzPayloads = [
      '', // Vacío
      '{}', // JSON vacío
      JSON.stringify({ unexpectedKey: 12345, nullValue: null, boolVal: true }),
      JSON.stringify({ id: -1, offset: 'NaN', limit: 999999999 }),
      JSON.stringify({ text: '<script>alert(1)</script>', emoji: '🚀🔥💻' }),
      '{"brokenJson": true' // Malformado sintáctico
    ];

    let totalFuzzAttempts = 0;
    const error5xxDetected = [];

    for (const targetPath of ['/api/v1/auth/demo-login', '/api/v1/auth/login']) {
      const targetUrl = `${baseUrl}${targetPath}`;
      const method = 'POST';
      for (const payload of fuzzPayloads) {
        totalFuzzAttempts++;
        try {
          const reqOptions = {
            method,
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json'
            }
          };

          if (['POST', 'PUT', 'PATCH'].includes(method)) {
            reqOptions.body = payload;
          }

          const fuzzRes = await fetch(targetUrl, reqOptions);
          // NUNCA debe arrojar 500 o 5xx: el servidor debe rechazar limpiamente (400, 401, 403, 404, 422)
          if (fuzzRes.status >= 500) {
            error5xxDetected.push({
              route: `${method} ${targetUrl}`,
              status: fuzzRes.status,
              payload: payload.slice(0, 50)
            });
          }
        } catch {
          // Errores de red locales no son 5xx de servidor
        }
      }
    }

    assert.equal(
      error5xxDetected.length,
      0,
      `Fuzzing de contrato OpenAPI detectó ${error5xxDetected.length} respuestas 5xx: ${JSON.stringify(error5xxDetected)}`
    );
    assert.ok(totalFuzzAttempts >= 12, `Se ejecutaron ${totalFuzzAttempts} pruebas de fuzzing seguro`);
  } finally {
    config.AUTH_MODE = originalAuthMode;
    server.close();
    await closeDbPool();
  }
});

test('IA01b-T03 - OpenAPI marca los endpoints IA legacy como lectura bloqueada y sin body', () => {
  const rootDir = path.resolve(process.cwd());
  const jsonPath = path.join(rootDir, 'docs', 'api', 'openapi.json');
  const jsonContent = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
  const configRoute = ROUTES.find(route => route.method === 'put' && route.fullPath === '/api/v1/ai/config');
  const connectionRoute = ROUTES.find(route => route.method === 'post' && route.fullPath === '/api/v1/ai/test-connection');

  assert.equal(configRoute?.permission, 'ai_config:read');
  assert.equal(connectionRoute?.permission, 'ai_config:read');
  assert.equal(configRoute?.noRequestBody, true);
  assert.equal(connectionRoute?.noRequestBody, true);

  for (const [pathKey, method] of [['/api/v1/ai/config', 'put'], ['/api/v1/ai/test-connection', 'post']]) {
    const operation = jsonContent.paths[pathKey]?.[method];
    assert.ok(operation, `${method.toUpperCase()} ${pathKey} debe existir en OpenAPI`);
    assert.match(operation.summary, /legacy bloqueada/i);
    assert.match(operation.description, /ai_config:read/);
    assert.equal(Object.hasOwn(operation, 'requestBody'), false, `${method.toUpperCase()} ${pathKey} no requiere body`);
  }

  const ordinaryPost = ROUTES.find(route => route.method === 'post' && route.noRequestBody !== true);
  assert.ok(ordinaryPost, 'Debe existir una ruta POST ordinaria para comprobar el default global');
  const ordinaryPath = (ordinaryPost.fullPath || `/api/v1${ordinaryPost.path}`).replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
  assert.equal(jsonContent.paths[ordinaryPath]?.post?.requestBody?.required, true,
    'El generador conserva el requestBody requerido para el resto de rutas POST');
});

test('PA14-T04: verify-link conserva contrato estricto y ruta pública en OpenAPI', () => {
  const rootDir = path.resolve(process.cwd());
  const openapi = JSON.parse(fs.readFileSync(path.join(rootDir, 'docs', 'api', 'openapi.json'), 'utf8'));
  const yaml = fs.readFileSync(path.join(rootDir, 'docs', 'api', 'openapi.yaml'), 'utf8');
  const fullPath = '/api/v1/auth/email/verify-link';
  const route = ROUTES.find(value => value.method === 'post' && value.fullPath === fullPath);
  const operation = openapi.paths[fullPath]?.post;

  assert.equal(route?.permission, 'public');
  assert.equal(route?.schema?.body, PilotEmailLinkVerifySchema.body);
  assert.ok(operation, 'verify-link figura en OpenAPI JSON');
  assert.deepEqual(operation.security, [], 'la ruta no declara BearerAuth');
  assert.equal(operation.requestBody?.required, true);
  assert.equal((operation.parameters || []).some(value => /token/i.test(value.name)), false,
    'el bearer no se publica como query/path parameter');
  assert.ok(yaml.includes(`  ${fullPath}:`), 'verify-link figura en OpenAPI YAML');

  const valid = { flowId: 'flow_pa14_001', token: 'x'.repeat(43) };
  assert.equal(PilotEmailLinkVerifySchema.body.safeParse(valid).success, true);
  assert.equal(PilotEmailLinkVerifySchema.body.safeParse({ ...valid, tenantId: 'tenant-b' }).success, false,
    'el cliente no puede elegir tenant con el secreto');
  assert.equal(PilotEmailLinkVerifySchema.body.safeParse({ ...valid, token: 'short' }).success, false);

  for (const pathKey of [
    '/api/v1/auth/email/context', '/api/v1/auth/email/request', '/api/v1/auth/email/verify',
    '/api/v1/auth/email/memberships', '/api/v1/auth/email/select'
  ]) {
    const method = pathKey.endsWith('/context') || pathKey.endsWith('/memberships') ? 'get' : 'post';
    assert.ok(openapi.paths[pathKey]?.[method], `${method.toUpperCase()} ${pathKey} permanece en OpenAPI`);
  }
});
