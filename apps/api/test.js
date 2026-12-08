import test from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';

process.env.NODE_ENV = 'test';
process.env.SUPPRESS_LISTEN = 'true';

const { app } = await import('./dist/server.js');

test('API safe profile exposes health and keeps the legacy demo login disabled', async () => {
  const health = await request(app).get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.body.status, 'UP');

  const legacyLogin = await request(app).post('/api/auth/login').send({ role: 'docente' });
  assert.equal(legacyLogin.status, 404);
});
