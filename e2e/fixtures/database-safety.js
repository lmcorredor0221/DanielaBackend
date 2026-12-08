import { assertDisposableDatabase } from '../../apps/api/test/helpers/db.js';

/** Ensure the E2E guard and the API pool resolve to the same disposable DB. */
export function assertE2EDatabaseTarget(
  testDatabaseUrl = process.env.TEST_DATABASE_URL,
  configuredDatabaseUrl = process.env.DATABASE_URL
) {
  if (!testDatabaseUrl || !configuredDatabaseUrl) {
    throw new Error('E2E safety: TEST_DATABASE_URL and DATABASE_URL are both required before any SQL; no SQL was executed.');
  }
  assertDisposableDatabase(testDatabaseUrl);
  assertDisposableDatabase(configuredDatabaseUrl);

  const checked = new URL(testDatabaseUrl);
  const used = new URL(configuredDatabaseUrl);
  const host = checked.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(checked.port || 5432);
  const database = decodeURIComponent(checked.pathname.replace(/^\//, '')).toLowerCase();
  if (!['postgres:', 'postgresql:'].includes(checked.protocol) ||
      !['localhost', '127.0.0.1', '::1'].includes(host) ||
      !Number.isInteger(port) || port < 1 || port > 65535 || port === 5432 ||
      !/(test|disposable|isolated)/i.test(database)) {
    throw new Error('E2E safety: only a local disposable database is allowed; no SQL was executed.');
  }
  if (checked.href !== used.href) {
    throw new Error(
      'E2E safety: TEST_DATABASE_URL and DATABASE_URL must point to the exact same disposable database; no SQL was executed.'
    );
  }
  return checked.href;
}

/** Build a least-privilege worker fixture URL on the active dynamic test port. */
export function e2eWorkerDatabaseFixtureUrl(username = 'auth_mail_executor_login', password = 'fixture') {
  const source = process.env.E2E_BASE_DATABASE_URL || process.env.TEST_DATABASE_URL;
  assertDisposableDatabase(source);
  const url = new URL(source);
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(url.port || 5432);
  if (!['localhost', '127.0.0.1', '::1'].includes(host) || !Number.isInteger(port) || port === 5432) {
    throw new Error('E2E safety: worker fixture must use the active dynamic loopback port.');
  }
  url.username = username;
  url.password = password;
  return url.href;
}
