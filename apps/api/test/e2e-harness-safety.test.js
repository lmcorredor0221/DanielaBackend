import test from 'node:test';
import assert from 'node:assert/strict';
import { assertE2EDatabaseTarget, e2eWorkerDatabaseFixtureUrl } from '../../../e2e/fixtures/database-safety.js';
import { assertLocalE2ERequest } from '../../../e2e/fixtures/network-safety.js';

const disposableA = 'postgres://test:test@127.0.0.1:55431/plataforma_test_disposable';
const disposableB = 'postgres://test:test@127.0.0.1:55432/another_test_disposable';

test('E2E database guard accepts only an explicitly matching disposable target', () => {
  assert.equal(assertE2EDatabaseTarget(disposableA, disposableA), new URL(disposableA).href);
});

test('E2E database guard rejects missing or non-disposable targets before SQL', () => {
  assert.throws(() => assertE2EDatabaseTarget(undefined, disposableA), /TEST_DATABASE_URL and DATABASE_URL/);
  assert.throws(
    () => assertE2EDatabaseTarget(disposableA, 'postgres://x:y@127.0.0.1:5432/plataforma_pedagogica'),
    /Operación bloqueada antes de SQL/
  );
});

test('E2E database guard rejects mismatched disposable URLs before SQL', () => {
  assert.throws(() => assertE2EDatabaseTarget(disposableA, disposableB), /exact same disposable database/);
});

test('E2E database guard rejects remote disposable-named databases before SQL', () => {
  const remote = 'postgres://test:test@db.example.invalid:55431/plataforma_test_disposable';
  assert.throws(() => assertE2EDatabaseTarget(remote, remote), /only a local disposable database/);
});

test('E2E database guard rejects the persistent default PostgreSQL port before SQL', () => {
  const fixedPort = 'postgres://test:test@127.0.0.1:5432/plataforma_test_disposable';
  assert.throws(() => assertE2EDatabaseTarget(fixedPort, fixedPort), /only a local disposable database/);
});

test('E2E worker fixture inherits the dynamic disposable database target', () => {
  const url = new URL(e2eWorkerDatabaseFixtureUrl());
  assert.equal(Number(url.port), Number(new URL(process.env.TEST_DATABASE_URL).port));
  assert.notEqual(Number(url.port), 5432);
  assert.equal(url.username, 'auth_mail_executor_login');
});

test('E2E network guard permits loopback services and blocks remote destinations', () => {
  assert.equal(assertLocalE2ERequest('http://127.0.0.1:43821/health').hostname, '127.0.0.1');
  assert.throws(() => assertLocalE2ERequest('https://api.openai.com/v1/responses'), /outbound request blocked/);
});
