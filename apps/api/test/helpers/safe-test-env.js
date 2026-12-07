import { assertDisposableDatabase } from './db.js';

const fallback = 'postgres://fixture_user:fixture_password@127.0.0.1:5432/plataforma_test_disposable';
const testUrl = process.env.TEST_DATABASE_URL || fallback;
assertDisposableDatabase(testUrl);
const parsed = new URL(testUrl);
if (!['localhost','127.0.0.1','[::1]'].includes(parsed.hostname.toLowerCase())) {
  throw new Error('Prueba bloqueada antes de importar servicios: la base desechable debe ser local.');
}
process.env.NODE_ENV = 'test';
process.env.TEST_DATABASE_URL = testUrl;
process.env.DATABASE_URL = testUrl;
