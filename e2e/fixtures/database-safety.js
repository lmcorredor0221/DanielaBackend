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
  if (!['localhost', '127.0.0.1', '[::1]'].includes(checked.hostname.toLowerCase())) {
    throw new Error('E2E safety: only a local disposable database is allowed; no SQL was executed.');
  }
  if (checked.href !== used.href) {
    throw new Error(
      'E2E safety: TEST_DATABASE_URL and DATABASE_URL must point to the exact same disposable database; no SQL was executed.'
    );
  }
  return checked.href;
}
