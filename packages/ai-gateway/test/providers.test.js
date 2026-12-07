import assert from 'node:assert';
import http from 'node:http';
import {
  OpenAiProviderAdapter,
  GeminiProviderAdapter,
  DeepSeekProviderAdapter,
  ProviderNotConfiguredError,
  ProviderApiError
} from '../dist/index.js';

console.log('[ai-gateway:test] Ejecutando pruebas rigurosas de Provider Adapters...');

// 1. Sin clave API y sin AI_MODE=simulated => lanza ProviderNotConfiguredError
{
  delete process.env.OPENAI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  delete process.env.DEEPSEEK_API_KEY;
  delete process.env.AI_MODE;

  const openai = new OpenAiProviderAdapter('');
  await assert.rejects(
    async () => await openai.complete({ systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 100 }),
    (err) => err instanceof ProviderNotConfiguredError && err.code === 'AUTH'
  );

  const gemini = new GeminiProviderAdapter('');
  await assert.rejects(
    async () => await gemini.complete({ systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 100 }),
    (err) => err instanceof ProviderNotConfiguredError && err.code === 'AUTH'
  );

  const deepseek = new DeepSeekProviderAdapter('');
  await assert.rejects(
    async () => await deepseek.complete({ systemPrompt: 'sys', userPrompt: 'usr', maxTokens: 100 }),
    (err) => err instanceof ProviderNotConfiguredError && err.code === 'AUTH'
  );
}

// 2. Servidor HTTP falso para validar parámetros, cabeceras y errores
{
  let lastRequest = null;

  let mockStatus = 200;
  let mockBody = {
    choices: [{ message: { content: 'Respuesta OpenAI simulada en test' } }],
    usage: { prompt_tokens: 15, completion_tokens: 25, prompt_tokens_details: { cached_tokens: 5 } }
  };

  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      lastRequest = {
        method: req.method || 'GET',
        url: req.url || '/',
        headers: req.headers,
        body: raw ? JSON.parse(raw) : {}
      };
      res.writeHead(mockStatus, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mockBody));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = server.address().port;
  const mockUrl = `http://127.0.0.1:${port}`;

  try {
    // 2.1 OpenAI Adapter: temperatura personalizada y maxTokens
    const openai = new OpenAiProviderAdapter('test-openai-key', 'gpt-4o', mockUrl);
    const oRes = await openai.complete({
      systemPrompt: 'Eres un tutor',
      userPrompt: 'Explica fracciones',
      maxTokens: 350,
      temperature: 0.7
    });

    assert.strictEqual(oRes.text, 'Respuesta OpenAI simulada en test');
    assert.strictEqual(oRes.inputTokens, 15);
    assert.strictEqual(lastRequest.headers['authorization'], 'Bearer test-openai-key');
    assert.strictEqual(lastRequest.body.temperature, 0.7, 'Debe respetar la temperatura personalizada recibida');
    assert.strictEqual(lastRequest.body.max_tokens, 350);

    // 2.2 Gemini Adapter: cabecera x-goog-api-key en vez de query param
    mockBody = {
      candidates: [{ content: { parts: [{ text: 'Respuesta Gemini test' }] } }],
      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 18, cachedContentTokenCount: 6 }
    };
    const gemini = new GeminiProviderAdapter('test-gemini-key', 'gemini-1.5-flash', mockUrl);
    const gRes = await gemini.complete({
      systemPrompt: 'Sys gemini',
      userPrompt: 'User gemini',
      maxTokens: 200,
      temperature: 0.4
    });

    assert.strictEqual(gRes.text, 'Respuesta Gemini test');
    assert.strictEqual(lastRequest.headers['x-goog-api-key'], 'test-gemini-key', 'Gemini debe enviar clave en cabecera');
    assert.ok(!lastRequest.url.includes('key='), 'La clave nunca debe viajar en la URL');
    assert.strictEqual(lastRequest.body.generationConfig.temperature, 0.4);

    // 2.3 DeepSeek structured authoring can disable hidden reasoning so the
    // configured output budget is available to the JSON response itself.
    mockStatus = 200;
    mockBody = {
      choices: [{ message: { content: '{"ok":true}' } }],
      usage: { prompt_tokens: 11, completion_tokens: 7 }
    };
    const deepseekLive = new DeepSeekProviderAdapter('test-deepseek-key', 'deepseek-flash', mockUrl);
    const dRes = await deepseekLive.complete({
      systemPrompt: 'Return compact JSON.', userPrompt: 'Return {"ok":true}.', maxTokens: 10000,
      reasoningEffort: 'none', temperature: 0
    });
    assert.strictEqual(dRes.text, '{"ok":true}');
    assert.deepEqual(lastRequest.body.thinking, { type: 'disabled' });
    assert.strictEqual(lastRequest.body.max_tokens, 10000);
    assert.strictEqual(lastRequest.body.temperature, 0);
    assert.ok(!Object.hasOwn(lastRequest.body, 'reasoning_effort'));

    // Calls that do not request a mode retain provider-default reasoning.
    await deepseekLive.complete({ systemPrompt: 's', userPrompt: 'u', maxTokens: 20 });
    assert.ok(!Object.hasOwn(lastRequest.body, 'thinking'));

    // 2.4 Manejo y clasificación de errores HTTP (429 => RATE_LIMIT, 500 => SERVER, 401 => AUTH)
    mockStatus = 429;
    mockBody = { error: 'Rate limit exceeded' };
    await assert.rejects(
      async () => await openai.complete({ systemPrompt: 's', userPrompt: 'u', maxTokens: 50 }),
      (err) => err instanceof ProviderApiError && err.code === 'RATE_LIMIT' && err.status === 429
    );

    mockStatus = 500;
    mockBody = { error: 'Internal server error' };
    await assert.rejects(
      async () => await gemini.complete({ systemPrompt: 's', userPrompt: 'u', maxTokens: 50 }),
      (err) => err instanceof ProviderApiError && err.code === 'SERVER' && err.status === 500
    );

    mockStatus = 401;
    mockBody = { error: 'Invalid API key' };
    await assert.rejects(
      async () => await openai.complete({ systemPrompt: 's', userPrompt: 'u', maxTokens: 50 }),
      (err) => err instanceof ProviderApiError && err.code === 'AUTH' && err.status === 401
    );

  } finally {
    server.close();
  }
}

console.log('[ai-gateway:test] Pruebas de Provider Adapters completadas con éxito.');
