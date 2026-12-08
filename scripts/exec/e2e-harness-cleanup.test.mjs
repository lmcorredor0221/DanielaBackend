import test from 'node:test';
import assert from 'node:assert/strict';
import { E2EHarness } from '../../e2e/fixtures/harness.js';

function fakeServer(name, failures, shouldFail) {
  return {
    close(callback) {
      failures.calls.push(name);
      queueMicrotask(() => callback(shouldFail ? new Error(`${name} close failed`) : undefined));
    },
    closeAllConnections() {}
  };
}

test('E2E harness attempts every owned server close and restores process state after a cleanup error', async () => {
  const previous = process.env.AI_CALL_USAGE_SOURCE;
  const harness = new E2EHarness();
  const failures = { calls: [] };
  const originalAdapter = () => 'previous adapter';
  harness.aiServer = fakeServer('ai', failures, true);
  harness.idpServer = fakeServer('idp', failures, false);
  harness.apiServer = fakeServer('api', failures, true);
  harness.webServer = fakeServer('web', failures, false);
  harness.originalCreateAdapter = originalAdapter;
  harness.originalAiCallUsageSource = previous;

  try {
    await assert.rejects(harness.stop(), error => {
      assert.ok(error instanceof AggregateError);
      assert.deepEqual(error.cleanupFailures.map(item => item.name), ['AI mock server', 'API server']);
      return true;
    });
    assert.deepEqual(failures.calls, ['ai', 'idp', 'api', 'web']);
    assert.ok(harness.aiServer, 'failed server remains addressable for diagnosis');
    assert.equal(harness.idpServer, null);
    assert.ok(harness.apiServer, 'failed server remains addressable for diagnosis');
    assert.equal(harness.webServer, null);
    assert.equal(harness.originalCreateAdapter, null);
    assert.equal(process.env.AI_CALL_USAGE_SOURCE, previous);
  } finally {
    if (previous === undefined) delete process.env.AI_CALL_USAGE_SOURCE;
    else process.env.AI_CALL_USAGE_SOURCE = previous;
  }
});
