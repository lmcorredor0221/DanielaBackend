import type { ProviderAdapter } from './ai-gateway.js';

export type ProviderErrorCode = 'RATE_LIMIT' | 'SERVER' | 'AUTH' | 'TIMEOUT' | 'BAD_RESPONSE';

export class ProviderNotConfiguredError extends Error {
  public code = 'AUTH';
  constructor(providerName: string) {
    super(`El proveedor ${providerName} no tiene credenciales API configuradas.`);
    this.name = 'ProviderNotConfiguredError';
  }
}

export class ProviderApiError extends Error {
  public code: ProviderErrorCode;
  public status?: number;

  constructor(providerName: string, code: ProviderErrorCode, status?: number) {
    super(`Error en llamada a ${providerName}: [${code}]` + (status ? ` (Status HTTP ${status})` : ''));
    this.name = 'ProviderApiError';
    this.code = code;
    this.status = status;
  }
}

export interface ProviderCompletionOptions {
  systemPrompt: string;
  userPrompt: string;
  maxTokens: number;
  temperature?: number;
  cacheKey?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  reasoningEffort?: 'none' | 'low' | 'high' | 'max';
  responseFormat?: 'json_object';
}

export interface ProviderCompletionResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  latencyMs: number;
  simulated?: boolean;
  finishReason?: string;
}

function classifyHttpStatus(status: number): ProviderErrorCode {
  if (status === 401 || status === 403) return 'AUTH';
  if (status === 429) return 'RATE_LIMIT';
  if (status >= 500) return 'SERVER';
  return 'BAD_RESPONSE';
}

function isSimulationAllowed(): boolean {
  return process.env.AI_MODE === 'simulated' && process.env.NODE_ENV !== 'production';
}

export class OpenAiProviderAdapter implements ProviderAdapter {
  public providerName = 'openai';
  public defaultModel: string;
  private apiKey: string;
  private baseUrl: string;

  constructor(apiKey?: string, model: string = 'gpt-4o-mini', baseUrl: string = 'https://api.openai.com/v1/chat/completions') {
    this.apiKey = apiKey || process.env.OPENAI_API_KEY || '';
    this.defaultModel = model;
    this.baseUrl = baseUrl;
  }

  async complete(params: ProviderCompletionOptions): Promise<ProviderCompletionResult> {
    if (!this.apiKey) {
      if (isSimulationAllowed()) {
        return {
          text: `[OpenAI Simulado]: Respuesta pedagógica generada para: "${params.userPrompt.substring(0, 40)}..."`,
          inputTokens: Math.ceil((params.systemPrompt.length + params.userPrompt.length) / 4),
          outputTokens: 85,
          cachedTokens: params.cacheKey ? 120 : 0,
          latencyMs: 190,
          simulated: true
        };
      }
      throw new ProviderNotConfiguredError(this.providerName);
    }

    const start = Date.now();
    let res: Response;
    try {
      res = await fetch(this.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.defaultModel,
          messages: [
            { role: 'system', content: params.systemPrompt },
            { role: 'user', content: params.userPrompt }
          ],
          max_tokens: params.maxTokens,
          temperature: params.temperature ?? 0.3
        }),
        signal: params.signal || AbortSignal.timeout(Math.max(45000, params.timeoutMs || 45000))
      });
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ProviderApiError(this.providerName, 'TIMEOUT');
      }
      throw new ProviderApiError(this.providerName, 'SERVER');
    }

    if (!res.ok) {
      throw new ProviderApiError(this.providerName, classifyHttpStatus(res.status), res.status);
    }

    try {
      const data = await res.json() as any;
      const latencyMs = Date.now() - start;
      const text = data.choices?.[0]?.message?.content || '';
      const usage = data.usage || {};

      const finishReason = data.choices?.[0]?.finish_reason || 'stop';

      return {
        text,
        inputTokens: usage.prompt_tokens || 0,
        outputTokens: usage.completion_tokens || 0,
        cachedTokens: usage.prompt_tokens_details?.cached_tokens || 0,
        latencyMs,
        finishReason
      };
    } catch {
      throw new ProviderApiError(this.providerName, 'BAD_RESPONSE', res.status);
    }
  }
}

export class GeminiProviderAdapter implements ProviderAdapter {
  public providerName = 'google-gemini';
  public defaultModel: string;
  private apiKey: string;
  private baseUrl?: string;

  constructor(apiKey?: string, model: string = 'gemini-1.5-flash', baseUrl?: string) {
    this.apiKey = apiKey || process.env.GEMINI_API_KEY || '';
    this.defaultModel = model;
    this.baseUrl = baseUrl;
  }

  async complete(params: ProviderCompletionOptions): Promise<ProviderCompletionResult> {
    if (!this.apiKey) {
      if (isSimulationAllowed()) {
        return {
          text: `[Gemini Simulado]: Respuesta pedagógica generada para: "${params.userPrompt.substring(0, 40)}..."`,
          inputTokens: Math.ceil((params.systemPrompt.length + params.userPrompt.length) / 4),
          outputTokens: 90,
          cachedTokens: params.cacheKey ? 100 : 0,
          latencyMs: 180,
          simulated: true
        };
      }
      throw new ProviderNotConfiguredError(this.providerName);
    }

    const start = Date.now();
    // Clave obligatoriamente en cabecera x-goog-api-key (no en URL por seguridad)
    const targetUrl = this.baseUrl || `https://generativelanguage.googleapis.com/v1beta/models/${this.defaultModel}:generateContent`;

    let res: Response;
    try {
      res = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': this.apiKey
        },
        body: JSON.stringify({
          systemInstruction: {
            parts: [{ text: params.systemPrompt }]
          },
          contents: [
            {
              role: 'user',
              parts: [{ text: params.userPrompt }]
            }
          ],
          generationConfig: {
            maxOutputTokens: params.maxTokens,
            temperature: params.temperature ?? 0.3
          }
        }),
        signal: params.signal || AbortSignal.timeout(Math.max(45000, params.timeoutMs || 45000))
      });
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ProviderApiError(this.providerName, 'TIMEOUT');
      }
      throw new ProviderApiError(this.providerName, 'SERVER');
    }

    if (!res.ok) {
      throw new ProviderApiError(this.providerName, classifyHttpStatus(res.status), res.status);
    }

    try {
      const data = await res.json() as any;
      const latencyMs = Date.now() - start;
      const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const meta = data.usageMetadata || {};

      const candidate = data.candidates?.[0];
      const finishReason = candidate?.finishReason === 'MAX_TOKENS' ? 'length' : (candidate?.finishReason?.toLowerCase() || 'stop');

      return {
        text,
        inputTokens: meta.promptTokenCount || 0,
        outputTokens: meta.candidatesTokenCount || 0,
        cachedTokens: meta.cachedContentTokenCount || 0,
        latencyMs,
        finishReason
      };
    } catch {
      throw new ProviderApiError(this.providerName, 'BAD_RESPONSE', res.status);
    }
  }
}

export class DeepSeekProviderAdapter implements ProviderAdapter {
  public providerName = 'deepseek';
  public defaultModel: string;
  private apiKey: string;
  private baseUrl: string;

  constructor(apiKey?: string, model: string = 'deepseek-chat', baseUrl: string = 'https://api.deepseek.com/chat/completions') {
    this.apiKey = apiKey || process.env.DEEPSEEK_API_KEY || '';
    this.defaultModel = model;
    this.baseUrl = baseUrl;
  }

  async complete(params: ProviderCompletionOptions): Promise<ProviderCompletionResult> {
    const normalizedSystemPrompt = params.systemPrompt.trim();

    if (!this.apiKey) {
      if (isSimulationAllowed()) {
        const isCacheEligible = !!params.cacheKey || normalizedSystemPrompt.length > 200;
        const inputTokens = Math.ceil((normalizedSystemPrompt.length + params.userPrompt.length) / 4);
        const cachedTokens = isCacheEligible ? Math.ceil(normalizedSystemPrompt.length / 4) : 0;

        return {
          text: `[DeepSeek (${this.defaultModel}) Simulado]: Respuesta adaptativa generada para: "${params.userPrompt.substring(0, 40)}..."`,
          inputTokens,
          outputTokens: 95,
          cachedTokens,
          latencyMs: isCacheEligible ? 110 : 220,
          simulated: true
        };
      }
      throw new ProviderNotConfiguredError(this.providerName);
    }

    const start = Date.now();
    let res: Response;
    try {
      res = await fetch(this.baseUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiKey}`
        },
        body: JSON.stringify({
          model: this.defaultModel,
          messages: [
            { role: 'system', content: normalizedSystemPrompt },
            { role: 'user', content: params.userPrompt }
          ],
          max_tokens: params.maxTokens,
          ...(params.reasoningEffort === 'none'
            ? { thinking: { type: 'disabled' } }
            : params.reasoningEffort
              ? { thinking: { type: 'enabled' }, reasoning_effort: params.reasoningEffort }
              : {}),
          ...(params.responseFormat ? { response_format: { type: params.responseFormat } } : {}),
          temperature: this.defaultModel === 'deepseek-reasoner' || (params.reasoningEffort && params.reasoningEffort !== 'none')
            ? undefined : (params.temperature ?? 0.3),
          stream: false
        }),
        signal: params.signal || AbortSignal.timeout(Math.max(45000, params.timeoutMs || 45000))
      });
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ProviderApiError(this.providerName, 'TIMEOUT');
      }
      throw new ProviderApiError(this.providerName, 'SERVER');
    }

    if (!res.ok) {
      throw new ProviderApiError(this.providerName, classifyHttpStatus(res.status), res.status);
    }

    try {
      const data = await res.json() as any;
      const latencyMs = Date.now() - start;
      const text = data.choices?.[0]?.message?.content || '';
      const usage = data.usage || {};

      const hitTokens = usage.prompt_cache_hit_tokens || 0;
      const totalPromptTokens = usage.prompt_tokens || Math.ceil((normalizedSystemPrompt.length + params.userPrompt.length) / 4);

      const finishReason = data.choices?.[0]?.finish_reason || 'stop';

      return {
        text,
        inputTokens: totalPromptTokens,
        outputTokens: usage.completion_tokens || 0,
        cachedTokens: hitTokens,
        latencyMs,
        finishReason
      };
    } catch (err: any) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ProviderApiError(this.providerName, 'TIMEOUT');
      }
      throw new ProviderApiError(this.providerName, 'BAD_RESPONSE', res.status);
    }
  }
}
