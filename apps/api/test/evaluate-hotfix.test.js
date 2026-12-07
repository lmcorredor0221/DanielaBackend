import assert from 'node:assert';
import http from 'node:http';

process.env.NODE_ENV = 'test';
process.env.SUPPRESS_LISTEN = 'true';

const { app } = await import('../dist/server.js');
const { signAccessToken } = await import('../dist/security/tokens.js');
const { closeDbPool } = await import('../dist/db/pool.js');

const server = http.createServer(app);
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
const baseUrl = `http://127.0.0.1:${port}`;

const teacherToken = await signAccessToken({
  sub: 'u_docente_1',
  tid: 'inst_andina',
  role: 'docente',
  email: 'docente@andina.edu'
});

try {
  // 1. T066: El endpoint legado público /api/ai/evaluate fue retirado y debe retornar 404
  const res = await fetch(`${baseUrl}/api/ai/evaluate`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${teacherToken}`,
      'x-tenant-id': 'inst_andina'
    },
    body: JSON.stringify({
      studentResponse: 'Ayer compré caramelos'
    })
  });

  assert.strictEqual(res.status, 404, 'Endpoint legado /api/ai/evaluate debe responder 404 Not Found');

  // 2. T066: El endpoint legado público /api/ai/complete fue retirado y debe retornar 404
  const res2 = await fetch(`${baseUrl}/api/ai/complete`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${teacherToken}`,
      'x-tenant-id': 'inst_andina'
    },
    body: JSON.stringify({
      userPrompt: 'hola'
    })
  });

  assert.strictEqual(res2.status, 404, 'Endpoint legado /api/ai/complete debe responder 404 Not Found');

  console.log('[evaluate-hotfix.test] PASS: endpoints legados /api/ai/evaluate y /api/ai/complete retirados');
} finally {
  await new Promise((resolve) => server.close(resolve));
  await closeDbPool();
}
