import { createHash } from 'node:crypto';
import type { AgentRequest, AgentResponse, ModelUsageDto } from '@plataforma/contracts';
import { PiiRedactor, type KnownPiiEntities } from '../pii/pii-redactor.js';
import { QuotaGuard } from '../quota/quota-guard.js';
import { quotaPurposeForWorkflow } from '../quota/quota-types.js';
import { PriceCatalog } from '../pricing/price-catalog.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { MockProviderAdapter } from '../testing/mock-provider-adapter.js';

export { CircuitBreaker, CircuitBreakerOpenError } from './circuit-breaker.js';
export { MockProviderAdapter };

/** Keep audit IDs within ai_calls.id (VARCHAR(64)) while staying stable per request. */
function aiCallId(requestId: string): string {
  return `aic_${createHash('sha256').update(requestId).digest('hex').slice(0, 60)}`;
}

/** Provider returned usable text but stopped at its output token limit. Keep the
 * exact text so task-specific callers can preserve and present it for recovery. */
export class ProviderResponseTruncatedError extends Error {
  readonly code = 'AI_OUTPUT_TRUNCATED';
  constructor(
    readonly partialOutput: string,
    readonly finishReason: string,
    readonly provider: string,
    readonly model: string,
    readonly usage: Pick<ModelUsageDto, 'inputTokens' | 'outputTokens' | 'cachedTokens' | 'latencyMs' | 'estimatedCostUsd'>
  ) {
    super(`Respuesta de IA truncada por límite de tokens (finish_reason=${finishReason}) en proveedor ${provider}.`);
    this.name = 'ProviderResponseTruncatedError';
  }
}

export interface AiCallRecordPayload {
  id: string;
  tenantId: string;
  userId?: string | null;
  sessionId?: string | null;
  agentType: string;
  provider: string;
  model: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  latencyMs: number;
  estimatedCostUsd: number | null;
  attemptCount?: number;
  simulated?: boolean;
  requestId?: string | null;
  correlationId?: string | null;
  taskType?: string | null;
  workflowId?: string | null;
  workflowType?: string | null;
  stage?: string | null;
  interactionId?: string | null;
  licensePeriodId?: string | null;
  usageSource?: 'PROVIDER_REPORTED' | 'FIXTURE' | 'ESTIMATED' | 'UNKNOWN';
  callStatus?: 'COMPLETED' | 'REJECTED_RESPONSE' | 'FAILED_UNKNOWN';
  priceCatalogId?: string | null;
  priceEffectiveFrom?: number | null;
  inputCostPerM?: number | null;
  outputCostPerM?: number | null;
  cachedInputCostPerM?: number | null;
  createdAt: number;
}

export interface AiCallRecorder {
  recordCall(call: AiCallRecordPayload): Promise<void>;
  insert?(call: AiCallRecordPayload): Promise<void>;
}

/** Capture a successful provider response before gateway quota reconciliation. */
export interface AiProviderResponseCapture {
  response: AgentResponse<any>;
  simulated: boolean;
  attemptCount: number;
}
export type AiProviderResponseHook = (capture: AiProviderResponseCapture) => Promise<void>;

export type AiCallSink = AiCallRecorder;

export interface ProviderAdapter {
  providerName: string;
  defaultModel: string;
  complete(params: {
    systemPrompt: string;
    userPrompt: string;
    maxTokens: number;
    temperature?: number;
    cacheKey?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    /** Provider-neutral reasoning budget; DeepSeek maps `none` to thinking disabled. */
    reasoningEffort?: 'none' | 'low' | 'high' | 'max';
    responseFormat?: 'json_object';
  }): Promise<{
    text: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens: number;
    latencyMs: number;
    simulated?: boolean;
    finishReason?: string;
  }>;
}

export class AiGateway {
  private readonly circuitBreaker: CircuitBreaker;

  constructor(
    private readonly quotaGuard: QuotaGuard = new QuotaGuard(),
    private readonly adapter: ProviderAdapter = new MockProviderAdapter(),
    private readonly priceCatalog: PriceCatalog = new PriceCatalog(),
    private readonly aiCallRecorder?: AiCallRecorder,
    circuitBreaker?: CircuitBreaker
  ) {
    this.circuitBreaker = circuitBreaker || new CircuitBreaker();
  }

  /**
   * Pipeline del gateway v2:
   * (a) reserva atómica de cuota (fail-closed)
   * (b) PII con diccionario de entidades reales
   * (c) llamada con timeout, reintentos (429/5xx/red) y circuit breaker
   * (d) validar respuesta (finish_reason=length => error)
   * (e) medición con datos reales del proveedor (sin constantes sintéticas)
   * (f) registrar en ai_calls vía puerto AiCallSink
   * (g) ajustar cuota consumida
   */
  async execute<TInput extends { prompt?: string; [key: string]: unknown }, TOutput = Record<string, unknown>>(
    request: AgentRequest<TInput>,
    customHandler?: (redactedPrompt: string) => Promise<{ output: TOutput; observations: string[] }>,
    onProviderResponse?: AiProviderResponseHook
  ): Promise<AgentResponse<TOutput>> {
    const startTime = Date.now();
    const requestedAttempts = request.constraints.maxAttempts;
    if (requestedAttempts !== undefined && (!Number.isInteger(requestedAttempts) || Number(requestedAttempts) < 1 || Number(requestedAttempts) > 3)) {
      throw Object.assign(new Error('AI_MAX_ATTEMPTS_INVALID'), { code: 'AI_MAX_ATTEMPTS_INVALID' });
    }
    const maxAttempts = requestedAttempts === undefined ? 3 : Number(requestedAttempts);
    const rawPrompt = typeof request.input.prompt === 'string' ? request.input.prompt : JSON.stringify(request.input);
    const rawSystemPrompt = typeof request.input.systemPrompt === 'string' ? request.input.systemPrompt : '';
    // Estimate conservatively. The complete prompt includes the serialized input,
    // policy, history, rubric and retrieved context; using a generous divisor can
    // admit a request whose provider-reported input later exceeds its reservation.
    const estimatedInputTokens=Math.ceil((rawPrompt.length+rawSystemPrompt.length)/2);
    const estimatedOutputTokens=request.constraints.maxOutputTokens||1000;
    const estimatedTokensPerAttempt=estimatedInputTokens+estimatedOutputTokens;
    const estimatedCostPerAttemptUsd = this.priceCatalog.costUsd(
      this.adapter.providerName,
      this.adapter.defaultModel,
      { inputTokens: estimatedInputTokens, outputTokens: estimatedOutputTokens }
    );
    // Every real retry may have reached the provider and incurred cost. Reserve
    // the full authorized exposure before the first attempt; reconcile successful
    // calls to reported usage plus a conservative estimate for failed attempts.
    const estimatedTokens=estimatedTokensPerAttempt*maxAttempts;
    const estimatedCostUsd=estimatedCostPerAttemptUsd*maxAttempts;
    const quotaPurpose=quotaPurposeForWorkflow(request.usageContext?.workflowType);

    // (a) Reserva atómica de cuota de la institución (fail-closed)
    const quotaCheck = await this.quotaGuard.checkQuotaAsync({
      tenantId: request.tenantId,
      userId: (request as any).userId || null,
      reservationId:request.requestId,
      estimatedTokens,
      estimatedCostUsd,
      purpose:quotaPurpose
    });

    // (b) Seudonimización Ley 1581 con entidades reales
    const knownEntities: KnownPiiEntities | undefined =
      (request as any).entities || (request.input as any)?.entities;
    const redaction = PiiRedactor.redact(rawPrompt, knownEntities);
    // El prompt institucional lo ensambla el servidor, nunca una ruta genérica del alumno.
    const rawSystemPromptForRedaction = rawSystemPrompt || `Agent: ${request.agentType} - Policy: ${request.policyVersion}`;
    const systemRedaction = PiiRedactor.redact(rawSystemPromptForRedaction, knownEntities);
    const temperature = typeof request.constraints.temperature === 'number'
      ? Math.max(0, Math.min(2, request.constraints.temperature)) : undefined;

    let output: TOutput;
    let observations: string[] = [];
    let usage: ModelUsageDto;
    let isSimulated = ['mock', 'mock-provider'].includes(this.adapter.providerName);
    let finishReason:string|undefined;
    let providerAttempts = 0;
    let lastProviderResult: Awaited<ReturnType<ProviderAdapter['complete']>> | undefined;

    if (quotaCheck.warning) {
      observations.push(quotaCheck.warning);
    }
    if (redaction.hasRedactions || systemRedaction.hasRedactions) {
      observations.push(`Seudonimización Ley 1581 activa: ${redaction.redactionCount + systemRedaction.redactionCount} dato(s) sensible(s) protegido(s).`);
    }

    try {
      if (customHandler) {
        const handlerRes = await customHandler(redaction.redactedText);
        output = handlerRes.output;
        observations = observations.concat(handlerRes.observations);

        const inputTokens = Math.ceil(redaction.redactedText.length / 4);
        const outputTokens = typeof output === 'string' ? Math.ceil(output.length / 4) : 80;
        const cachedTokens = request.constraints.promptCacheEligible ? Math.floor(inputTokens * 0.4) : 0;
        const latencyMs = Date.now() - startTime;
        const estimatedCostUsdActual = this.priceCatalog.costUsd(
          this.adapter.providerName,
          this.adapter.defaultModel,
          { inputTokens, outputTokens, cachedTokens }
        );

        usage = {
          inputTokens,
          outputTokens,
          cachedTokens,
          latencyMs,
          estimatedCostUsd: estimatedCostUsdActual
        };
      } else {
        // (c) Llamada con Circuit Breaker, timeout y reintentos (429/5xx/red) con backoff y jitter
        const circuitKey = `${request.tenantId}:${this.adapter.providerName}`;
        this.circuitBreaker.beforeCall(circuitKey);

        let comp: {
          text: string;
          inputTokens: number;
          outputTokens: number;
          cachedTokens: number;
          latencyMs: number;
          simulated?: boolean;
          finishReason?: string;
        } | null = null;

        let lastError: any;

        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            const timeoutMs = Math.max(45000, Number(request.constraints.timeoutMs) || 45000);
            const timeoutSignal = AbortSignal.timeout(timeoutMs);
            providerAttempts++;
            comp = await this.adapter.complete({
              systemPrompt: systemRedaction.redactedText,
              userPrompt: redaction.redactedText,
              maxTokens: request.constraints.maxOutputTokens,
              temperature,
              cacheKey: request.constraints.promptCacheEligible ? `${request.agentType}_${request.policyVersion}` : undefined,
              signal: timeoutSignal,
              timeoutMs,
              reasoningEffort: request.constraints.reasoningEffort as 'none'|'low'|'high'|'max'|undefined,
              responseFormat: request.constraints.responseFormat as 'json_object'|undefined
            });
            lastProviderResult = comp;
            this.circuitBreaker.recordSuccess(circuitKey);
            break;
          } catch (err: any) {
            lastError = err;
            const isRetryable =
              err.code === 'RATE_LIMIT' ||
              err.code === 'SERVER' ||
              err.code === 'TIMEOUT' ||
              err.name === 'TimeoutError' ||
              err.name === 'AbortError' ||
              err.status === 429 ||
              (typeof err.status === 'number' && err.status >= 500);

            if (isRetryable && attempt < maxAttempts - 1) {
              const baseMs = 40 * Math.pow(2, attempt);
              const jitterMs = Math.floor(Math.random() * 20);
              await new Promise((r) => setTimeout(r, baseMs + jitterMs));
              continue;
            } else {
              this.circuitBreaker.recordFailure(circuitKey);
              throw err;
            }
          }
        }

        if (!comp) {
          throw lastError || new Error(`Fallo de ejecución en ${this.adapter.providerName}`);
        }
        isSimulated = isSimulated || comp.simulated === true;
        finishReason=comp.finishReason;
        if (request.constraints.requireLiveProvider === true && isSimulated) {
          throw new Error('Este flujo requiere un proveedor de IA configurado; no admite respuestas simuladas.');
        }

        // (d) Validar respuesta: truncado por finish_reason=length es error
        if (comp.finishReason === 'length') {
          const partialCost = this.priceCatalog.costUsd(this.adapter.providerName, this.adapter.defaultModel, {
            inputTokens: comp.inputTokens, outputTokens: comp.outputTokens, cachedTokens: comp.cachedTokens
          });
          throw new ProviderResponseTruncatedError(comp.text, comp.finishReason, this.adapter.providerName,
            this.adapter.defaultModel, {
              inputTokens: comp.inputTokens, outputTokens: comp.outputTokens, cachedTokens: comp.cachedTokens,
              latencyMs: comp.latencyMs, estimatedCostUsd: partialCost
            });
        }

        output = { reply: comp.text } as unknown as TOutput;

        // (e) Medición con datos REALES devueltos por el proveedor
        const costActual = this.priceCatalog.costUsd(
          this.adapter.providerName,
          this.adapter.defaultModel,
          {
            inputTokens: comp.inputTokens,
            outputTokens: comp.outputTokens,
            cachedTokens: comp.cachedTokens
          }
        );

        usage = {
          inputTokens: comp.inputTokens,
          outputTokens: comp.outputTokens,
          cachedTokens: comp.cachedTokens,
          latencyMs: comp.latencyMs,
          estimatedCostUsd: costActual
        };
      }
    } catch (err) {
      if (providerAttempts > 0) {
        const known = lastProviderResult;
        const knownCost = known ? this.priceCatalog.costUsd(this.adapter.providerName,this.adapter.defaultModel,
          { inputTokens:known.inputTokens,outputTokens:known.outputTokens,cachedTokens:known.cachedTokens }) : null;
        const priorAttemptInputTokens=known?Math.max(0,providerAttempts-1)*estimatedInputTokens:0;
        const priorAttemptOutputTokens=known?Math.max(0,providerAttempts-1)*estimatedOutputTokens:0;
        const priorAttemptCost=known?Math.max(0,providerAttempts-1)*estimatedCostPerAttemptUsd:0;
        const chargedInputTokens=known?known.inputTokens+priorAttemptInputTokens:0;
        const chargedOutputTokens=known?known.outputTokens+priorAttemptOutputTokens:0;
        const chargedCost=known?knownCost!+priorAttemptCost:0;
        const failedPriceEntry=this.priceCatalog.getEntry(this.adapter.providerName,this.adapter.defaultModel);
        const failedCall: AiCallRecordPayload = {
          id:aiCallId(request.requestId),tenantId:request.tenantId,userId:(request as any).userId||null,
          sessionId:(request as any).sessionId||null,agentType:request.agentType,provider:this.adapter.providerName,model:this.adapter.defaultModel,
          inputTokens:known?chargedInputTokens:null,outputTokens:known?chargedOutputTokens:null,cachedTokens:known?.cachedTokens??null,
          latencyMs:known?.latencyMs??(Date.now()-startTime),estimatedCostUsd:known?chargedCost:null,simulated:known?.simulated===true,
          requestId:request.requestId,correlationId:request.correlationId,taskType:request.taskType,
          workflowId:request.usageContext?.workflowId||null,workflowType:request.usageContext?.workflowType||null,
          stage:request.usageContext?.stage||null,interactionId:request.usageContext?.interactionId||null,
          licensePeriodId:request.usageContext?.licensePeriodId||null,usageSource:known?(providerAttempts>1?'ESTIMATED':'PROVIDER_REPORTED'):'UNKNOWN',
          callStatus:known?'REJECTED_RESPONSE':'FAILED_UNKNOWN',attemptCount:providerAttempts,
          priceCatalogId:failedPriceEntry?.id||null,
          priceEffectiveFrom:failedPriceEntry?.effectiveFrom??null,
          inputCostPerM:failedPriceEntry?.inputCostPerM??null,
          outputCostPerM:failedPriceEntry?.outputCostPerM??null,
          cachedInputCostPerM:failedPriceEntry?.cachedInputCostPerM??null,
          createdAt:startTime
        };
        try {
          if(typeof (this.aiCallRecorder as any)?.insert==='function') await (this.aiCallRecorder as any).insert(failedCall);
          else if(this.aiCallRecorder?.recordCall) await this.aiCallRecorder.recordCall(failedCall);
        } catch (recordError) {
          console.error('[AiGateway] Error registrando ai_call fallida:',recordError);
        }
        if (known) {
          await this.quotaGuard.recordUsageAsync({ tenantId:request.tenantId,userId:(request as any).userId||null,reservationId:request.requestId,
            estimatedTokens,estimatedCostUsd,inputTokens:chargedInputTokens,outputTokens:chargedOutputTokens,
            cachedTokens:known.cachedTokens,costUsd:chargedCost });
        } else {
          // Charge the reserved ceiling conservatively; ai_calls keeps actual usage/cost NULL.
          await this.quotaGuard.recordUnknownUsageAsync({tenantId:request.tenantId,userId:(request as any).userId||null,reservationId:request.requestId,
            estimatedTokens,estimatedCostUsd});
        }
      } else {
        await this.quotaGuard.releaseReservationAsync({
          tenantId: request.tenantId,
          userId: (request as any).userId || null,
          reservationId:request.requestId,
          estimatedTokens,
          estimatedCostUsd
        });
      }
      const tracedError:any=err&&typeof err==='object'?err:new Error(String(err));
      // Safe execution metadata lets durable workers distinguish a preflight/quota
      // rejection from an outcome that became uncertain after entering a provider.
      tracedError.providerAttemptCount=providerAttempts;
      tracedError.providerResponseReceived=Boolean(lastProviderResult);
      throw tracedError;
    }

    const configuredUsageSource = ['FIXTURE', 'PROVIDER_REPORTED'].includes(process.env.AI_CALL_USAGE_SOURCE || '')
      ? process.env.AI_CALL_USAGE_SOURCE as 'FIXTURE' | 'PROVIDER_REPORTED'
      : undefined;
    const usageSource = customHandler
      ? 'ESTIMATED'
      : (providerAttempts>1 ? 'ESTIMATED' : request.usageContext?.usageSource || configuredUsageSource || (isSimulated ? 'FIXTURE' : 'PROVIDER_REPORTED'));

    const priorAttemptInputTokens=Math.max(0,providerAttempts-1)*estimatedInputTokens;
    const priorAttemptOutputTokens=Math.max(0,providerAttempts-1)*estimatedOutputTokens;
    const priorAttemptCost=Math.max(0,providerAttempts-1)*estimatedCostPerAttemptUsd;
    const chargedInputTokens=usage.inputTokens+priorAttemptInputTokens;
    const chargedOutputTokens=usage.outputTokens+priorAttemptOutputTokens;
    const chargedCostUsd=usage.estimatedCostUsd+priorAttemptCost;
    usage={...usage,inputTokens:chargedInputTokens,outputTokens:chargedOutputTokens,estimatedCostUsd:chargedCostUsd};

    const response:AgentResponse<TOutput>={
      requestId: request.requestId,
      correlationId: request.correlationId,
      agentType: request.agentType,
      status: 'COMPLETED',
      output,
      observations,
      modelMetadata: {
        provider: this.adapter.providerName,
        model: this.adapter.defaultModel,
        promptVersion: request.policyVersion,
        finishReason,
        effectiveMaxOutputTokens:request.constraints.maxOutputTokens,
        usageSource
      },
      usage
    };
    let responseCaptureError:unknown;
    if(onProviderResponse){
      try{await onProviderResponse({response,simulated:isSimulated,attemptCount:providerAttempts});}
      catch(error){responseCaptureError=error;}
    }

    // (f) Registrar en ai_calls vía puerto AiCallSink
    if (this.aiCallRecorder) {
      const priceEntry = this.priceCatalog.getEntry(this.adapter.providerName, this.adapter.defaultModel);
      const fallbackPrice = priceEntry ? null : {
        inputCostPerM: 0.15,
        outputCostPerM: 0.60,
        cachedInputCostPerM: 0.15
      };
      const callData: AiCallRecordPayload = {
        id: aiCallId(request.requestId),
        tenantId: request.tenantId,
        userId: (request as any).userId || null,
        sessionId: (request as any).sessionId || null,
        agentType: request.agentType,
        provider: this.adapter.providerName,
        model: this.adapter.defaultModel,
        inputTokens: chargedInputTokens,
        outputTokens: chargedOutputTokens,
        cachedTokens: usage.cachedTokens,
        latencyMs: usage.latencyMs,
        estimatedCostUsd: chargedCostUsd,
        simulated: isSimulated,
        requestId: request.requestId,
        correlationId: request.correlationId,
        taskType: request.taskType,
        workflowId: request.usageContext?.workflowId || null,
        workflowType: request.usageContext?.workflowType || null,
        stage: request.usageContext?.stage || null,
        interactionId: request.usageContext?.interactionId || null,
        licensePeriodId: request.usageContext?.licensePeriodId || null,
        usageSource,
        callStatus: 'COMPLETED',
        attemptCount: providerAttempts,
        priceCatalogId: priceEntry?.id || (fallbackPrice ? 'fallback_openai_base' : null),
        priceEffectiveFrom: priceEntry?.effectiveFrom ?? null,
        inputCostPerM: priceEntry?.inputCostPerM ?? fallbackPrice?.inputCostPerM ?? null,
        outputCostPerM: priceEntry?.outputCostPerM ?? fallbackPrice?.outputCostPerM ?? null,
        cachedInputCostPerM: priceEntry?.cachedInputCostPerM ?? fallbackPrice?.cachedInputCostPerM ?? null,
        createdAt: startTime
      };
      try {
        if (typeof (this.aiCallRecorder as any).insert === 'function') {
          await (this.aiCallRecorder as any).insert(callData);
        } else if (typeof this.aiCallRecorder.recordCall === 'function') {
          await this.aiCallRecorder.recordCall(callData);
        }
      } catch (err) {
        console.error('[AiGateway] Error registrando ai_call en sink:', err);
      }
    }

    // (g) Ajustar cuota real consumida (reconciliando reserva previa sin doble conteo)
    await this.quotaGuard.recordUsageAsync({
      tenantId: request.tenantId,
      userId: (request as any).userId || null,
      reservationId:request.requestId,
      estimatedTokens,
      estimatedCostUsd,
      inputTokens: chargedInputTokens,
      outputTokens: chargedOutputTokens,
      cachedTokens: usage.cachedTokens,
      costUsd: chargedCostUsd,
      now: startTime
    });
    if(responseCaptureError){
      throw Object.assign(new Error('El proveedor respondió y su consumo quedó conciliado, pero no se pudo guardar el recibo durable de la respuesta.'),
        {code:'AI_RESPONSE_RECEIPT_FAILED',providerResponseReceived:true,responseUsage:usage,cause:responseCaptureError});
    }
    return response;
  }

  /**
   * @deprecated Utilice execute() en su lugar. Alias de compatibilidad hacia atrás.
   */
  async dispatch<TInput extends { prompt?: string; [key: string]: unknown }, TOutput = Record<string, unknown>>(
    request: AgentRequest<TInput>,
    customHandler?: (redactedPrompt: string) => Promise<{ output: TOutput; observations: string[] }>,
    onProviderResponse?: AiProviderResponseHook
  ): Promise<AgentResponse<TOutput>> {
    return this.execute(request, customHandler, onProviderResponse);
  }

  /** Idempotently settles a response receipt persisted before a worker restart. */
  async reconcileCapturedResponse<TInput extends { prompt?: string; [key: string]: unknown },TOutput=Record<string,unknown>>(
    request:AgentRequest<TInput>,capture:AiProviderResponseCapture
  ):Promise<void>{
    const response=capture?.response;
    if(!response||response.status!=='COMPLETED'||response.requestId!==request.requestId||
      !Number.isFinite(response.usage?.inputTokens)||!Number.isFinite(response.usage?.outputTokens)||
      !Number.isFinite(response.usage?.estimatedCostUsd)||!Number.isInteger(capture.attemptCount)||capture.attemptCount<1)
      throw Object.assign(new Error('El recibo de respuesta no corresponde a la solicitud de IA.'),{code:'AI_RESPONSE_RECEIPT_INVALID'});
    const rawPrompt=typeof request.input.prompt==='string'?request.input.prompt:JSON.stringify(request.input);
    const rawSystemPrompt=typeof request.input.systemPrompt==='string'?request.input.systemPrompt:'';
    const estimatedTokensPerAttempt=Math.ceil((rawPrompt.length+rawSystemPrompt.length)/2)+(request.constraints.maxOutputTokens||1000);
    const estimatedCostPerAttemptUsd=this.priceCatalog.costUsd(this.adapter.providerName,this.adapter.defaultModel,
      {inputTokens:Math.ceil((rawPrompt.length+rawSystemPrompt.length)/2),outputTokens:request.constraints.maxOutputTokens||1000});
    const attemptCount=capture.attemptCount;
    const estimatedTokens=estimatedTokensPerAttempt*attemptCount,estimatedCostUsd=estimatedCostPerAttemptUsd*attemptCount;
    const usage=response.usage,source=response.modelMetadata.usageSource||'UNKNOWN';
    const callData:AiCallRecordPayload={id:aiCallId(request.requestId),tenantId:request.tenantId,userId:(request as any).userId||null,
      sessionId:(request as any).sessionId||null,agentType:request.agentType,provider:response.modelMetadata.provider,model:response.modelMetadata.model,
      inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,cachedTokens:usage.cachedTokens,latencyMs:usage.latencyMs,
      estimatedCostUsd:usage.estimatedCostUsd,simulated:capture.simulated,requestId:request.requestId,correlationId:request.correlationId,
      taskType:request.taskType,workflowId:request.usageContext?.workflowId||null,workflowType:request.usageContext?.workflowType||null,
      stage:request.usageContext?.stage||null,interactionId:request.usageContext?.interactionId||null,
      licensePeriodId:request.usageContext?.licensePeriodId||null,usageSource:source==='ESTIMATED'?'ESTIMATED':source==='FIXTURE'?'FIXTURE':'PROVIDER_REPORTED',
      callStatus:'COMPLETED',attemptCount,priceCatalogId:this.priceCatalog.getEntry(response.modelMetadata.provider,response.modelMetadata.model)?.id||null,
      createdAt:Date.now()};
    if(typeof (this.aiCallRecorder as any)?.insert==='function')await (this.aiCallRecorder as any).insert(callData);
    else if(this.aiCallRecorder?.recordCall)await this.aiCallRecorder.recordCall(callData);
    await this.quotaGuard.recordUsageAsync({tenantId:request.tenantId,userId:(request as any).userId||null,reservationId:request.requestId,
      estimatedTokens,estimatedCostUsd,inputTokens:usage.inputTokens,outputTokens:usage.outputTokens,cachedTokens:usage.cachedTokens,
      costUsd:usage.estimatedCostUsd,now:Date.now()});
  }

  getPriceCatalog(): PriceCatalog {
    return this.priceCatalog;
  }

  getQuotaGuard(): QuotaGuard {
    return this.quotaGuard;
  }

  getCircuitBreaker(): CircuitBreaker {
    return this.circuitBreaker;
  }
}
