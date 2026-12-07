import assert from 'node:assert';
import http from 'node:http';
import express from 'express';
import { z } from 'zod';
import { app } from '../dist/server.js';
import { closeDbPool } from '../dist/db/pool.js';
import { validate } from '../dist/http/validate.js';
import { problemErrorHandler } from '../dist/http/problem.js';

console.log('[api:test] Ejecutando pruebas de endurecimiento HTTP (T031)...');

// 1. Crear una subaplicación o app dedicada para pruebas de validación y 500
const testApp = express();
testApp.use(express.json());
testApp.post(
  '/test/validate',
  validate({
    body: z.object({
      nombre: z.string(),
      edad: z.number().int().min(1)
    }).strict()
  }),
  (req, res) => {
    res.json({ ok: true, data: req.body });
  }
);
testApp.get('/test/error-500', (_req, _res, next) => {
  next(new Error('Mensaje confidencial de base de datos'));
});
testApp.use(problemErrorHandler);

// Servidor principal con la app real
const mainServer = http.createServer(app);
await new Promise((resolve) => mainServer.listen(0, '127.0.0.1', resolve));
const mainPort = mainServer.address().port;
const mainBaseUrl = `http://127.0.0.1:${mainPort}`;

// Servidor secundario para endpoints de prueba de middlewares
const auxServer = http.createServer(testApp);
await new Promise((resolve) => auxServer.listen(0, '127.0.0.1', resolve));
const auxPort = auxServer.address().port;
const auxBaseUrl = `http://127.0.0.1:${auxPort}`;

try {
  // 1. Cabeceras de seguridad Helmet presentes en mainServer
  const resHelmet = await fetch(`${mainBaseUrl}/healthz`);
  assert.strictEqual(resHelmet.status, 200);
  assert.strictEqual(resHelmet.headers.get('x-content-type-options'), 'nosniff', 'Falta x-content-type-options');
  assert.ok(resHelmet.headers.get('content-security-policy')?.includes("default-src 'self'"), 'Falta CSP estricto');
  assert.ok(resHelmet.headers.get('x-correlation-id') !== null, 'Falta x-correlation-id');

  // 2. CORS: origen no listado no recibe Access-Control-Allow-Origin
  const resCorsUnallowed = await fetch(`${mainBaseUrl}/api/health`, {
    headers: { Origin: 'https://sitio-malicioso-no-autorizado.com' }
  });
  assert.strictEqual(
    resCorsUnallowed.headers.get('access-control-allow-origin'),
    null,
    'Origen no listado no debe recibir cabecera access-control-allow-origin'
  );

  // Origen listado sí recibe cabecera
  const resCorsAllowed = await fetch(`${mainBaseUrl}/api/health`, {
    headers: { Origin: 'http://localhost:3000' }
  });
  assert.strictEqual(
    resCorsAllowed.headers.get('access-control-allow-origin'),
    'http://localhost:3000',
    'Origen autorizado debe ser reflejado en CORS'
  );

  // 3. Payload demasiado grande (> 100 KB) retorna 413
  const hugePayload = JSON.stringify({ data: 'x'.repeat(150 * 1024) });
  const resLarge = await fetch(`${mainBaseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: hugePayload
  });
  assert.strictEqual(resLarge.status, 413, 'Cuerpo > 100 KB debe responder 413');
  const probLarge = await resLarge.json();
  assert.strictEqual(probLarge.code, 'PAYLOAD_TOO_LARGE');

  // 4. Validación estricta Zod: campo desconocido en body genera 400
  const resExtraField = await fetch(`${auxBaseUrl}/test/validate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ nombre: 'Ana', edad: 25, campoInesperado: 'hack' })
  });
  assert.strictEqual(resExtraField.status, 400, 'Campo desconocido en esquema estricto debe dar 400');
  const probExtra = await resExtraField.json();
  assert.strictEqual(probExtra.code, 'VALIDATION_FAILED');
  assert.ok(probExtra.errors.length > 0);

  // 5. Error 500 no expone mensajes internos en producción
  const origEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const res500 = await fetch(`${auxBaseUrl}/test/error-500`);
    assert.strictEqual(res500.status, 500);
    const prob500 = await res500.json();
    assert.strictEqual(prob500.code, 'INTERNAL_SERVER_ERROR');
    assert.ok(
      !prob500.detail?.includes('confidencial'),
      'El detalle en 500 producción no debe filtrar mensajes internos'
    );
  } finally {
    process.env.NODE_ENV = origEnv;
  }

  // 6. Ruta no encontrada bajo /api retorna 404 Problem JSON
  const res404 = await fetch(`${mainBaseUrl}/api/ruta-fantasma-inexistente`);
  assert.strictEqual(res404.status, 404);
  const prob404 = await res404.json();
  assert.strictEqual(prob404.code, 'NOT_FOUND');
} finally {
  await new Promise((resolve) => mainServer.close(resolve));
  await new Promise((resolve) => auxServer.close(resolve));
  await closeDbPool();
}

console.log('[api:test] Todas las pruebas de endurecimiento HTTP (T031) pasaron exitosamente.');
