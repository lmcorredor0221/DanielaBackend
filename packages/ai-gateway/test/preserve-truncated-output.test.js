import test from 'node:test';
import assert from 'node:assert/strict';
import { AiGateway, QuotaGuard, MemoryQuotaStore, PriceCatalog, ProviderResponseTruncatedError } from '../dist/index.js';

test('gateway retains provider text and accounts usage when finish_reason is length', async () => {
  const guard = new QuotaGuard(new MemoryQuotaStore());
  const tenantId = `tenant_partial_${Date.now()}`;
  guard.registerTenant({ tenantId, monthlyTokenLimit: 10000, monthlyBudgetUsd: 10, alertThresholdPercentage: 80 });
  const partial = '{"text":"provider output cut at the configured boundary';
  let recorded;
  const adapter = { providerName: 'deepseek', defaultModel: 'deepseek-chat', async complete(params) {
    assert.equal(params.maxTokens, 3000);
    return { text: partial, inputTokens: 1200, outputTokens: 3000, cachedTokens: 0, latencyMs: 900, finishReason: 'length' };
  }};
  const gateway = new AiGateway(guard, adapter, new PriceCatalog(), { recordCall: async row => { recorded = row; } });
  await assert.rejects(gateway.execute({
    requestId: 'partial-output-request', correlationId: 'partial-output-correlation', tenantId,
    agentType: 'AuthoringAgent', taskType: 'instruction_composition', policyVersion: 'test',
    input: { prompt: 'compose' }, constraints: { maxOutputTokens: 3000 }
  }), error => {
    assert.ok(error instanceof ProviderResponseTruncatedError);
    assert.equal(error.partialOutput, partial);
    assert.equal(error.finishReason, 'length');
    assert.equal(error.usage.outputTokens, 3000);
    return true;
  });
  assert.equal(recorded.callStatus, 'REJECTED_RESPONSE');
  assert.equal(recorded.outputTokens, 3000);
  assert.equal(recorded.priceCatalogId, 'prc_deepseek_chat');
  assert.equal(recorded.priceEffectiveFrom, 0);
  assert.equal(recorded.inputCostPerM, 0.14);
  assert.equal(recorded.outputCostPerM, 0.28);
  assert.equal(recorded.cachedInputCostPerM, 0.014);
  assert.equal((await guard.getUsage(tenantId)).totalTokens, 4200);
});
