import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AiGateway, MockProviderAdapter, QuotaGuard, PriceCatalog } from '../dist/index.js';

test('mock authoring adapter distingue FULL de HINTS aunque FULL solicite políticas de pistas', async () => {
  const adapter = new MockProviderAdapter();
  const full = await adapter.complete({ systemPrompt: 'AuthoringAgent selective_generation', userPrompt: 'TAREA: Genera una propuesta completa. Incluye hintsPolicy, pistas graduales, exampleQ y exampleA.' , maxTokens: 500 });
  assert.match(full.text, /Taller Generado por Mock/);
  assert.match(full.text, /exampleQ/);
  assert.doesNotMatch(full.text, /Pregunta base conservada/);

  const hints = await adapter.complete({ systemPrompt: 'AuthoringAgent selective_generation', userPrompt: 'TAREA: Genera o regenera las pistas para los ítems del taller sin modificar preguntas ni rúbrica.', maxTokens: 200 });
  assert.match(hints.text, /Pregunta base conservada/);
  assert.doesNotMatch(hints.text, /Taller Generado por Mock/);
});

test('mock authoring fixtures keep generated workshop text in each selected content language',async()=>{
 const adapter=new MockProviderAdapter();
 const expected={en:['Understanding','Recognizes the concept'],fr:['Compréhension','Reconnaît le concept'],pt:['Compreensão','Reconhece o conceito']};
 const instruction={en:'Required content language: English',fr:'Langue de contenu obligatoire : français',pt:'Idioma de conteúdo obrigatório: português'};
 for(const [language,terms] of Object.entries(expected)){
  const generated=await adapter.complete({systemPrompt:`AuthoringAgent\n${instruction[language]}\nETAPA RUBRIC:`,userPrompt:'TAREA: Genera la rúbrica.',maxTokens:500});
  for(const term of terms)assert.ok(generated.text.includes(term),`${language} fixture debe incluir ${term}`);
  assert.doesNotMatch(generated.text,/Taller Generado por Mock|Desarrollar competencias de prueba/);
 }
});

test('gateway preserves server pedagogy and temperature while redacting both messages', async () => {
  let sent;
  const adapter = {
    providerName: 'test-provider', defaultModel: 'test-model',
    async complete(input) {
      sent = input;
      return { text: '{"reply":"¿Cómo lo justificarías?"}', inputTokens: 20, outputTokens: 12, cachedTokens: 0, latencyMs: 1 };
    }
  };
  const quota = new QuotaGuard();
  quota.registerTenant({ tenantId: 't_prompt', monthlyTokenLimit: 10000, monthlyBudgetUsd: 10, alertThresholdPercentage: 80 });
  const gateway = new AiGateway(quota, adapter, new PriceCatalog([{id:'fixture',provider:adapter.providerName,model:adapter.defaultModel,inputCostPerM:1,outputCostPerM:2,cachedInputCostPerM:0.1,active:true,effectiveFrom:0}]));
  const result = await gateway.execute({
    requestId: 'prompt-contract', correlationId: 'prompt-contract', tenantId: 't_prompt',
    agentType: 'TutorAgent', taskType: 'tutor_turn', policyVersion: 'tutor-v2', contextReferences: [],
    input: { systemPrompt: 'Regla docente: pregunta antes de explicar. Contacto docente@example.test', prompt: 'Soy alumno@example.test. ¿Qué significa volumen?' },
    constraints: { language: 'es', maxOutputTokens: 300, temperature: 0 }
  });
  assert.match(sent.systemPrompt, /Regla docente: pregunta antes de explicar/);
  assert.doesNotMatch(sent.systemPrompt, /docente@example\.test/);
  assert.doesNotMatch(sent.userPrompt, /alumno@example\.test/);
  assert.equal(sent.temperature, 0);
  assert.match(result.output.reply, /justificar/);
});

test('live educational flow rejects simulated payload even with a real provider name', async () => {
  const quota = new QuotaGuard();
  quota.registerTenant({ tenantId: 't_live', monthlyTokenLimit: 10000, monthlyBudgetUsd: 10, alertThresholdPercentage: 80 });
  const adapter = {providerName:'openai',defaultModel:'fixture',complete:async()=>({text:'{}',inputTokens:1,outputTokens:1,cachedTokens:0,latencyMs:1,simulated:true})};
  const gateway = new AiGateway(quota,adapter, new PriceCatalog([{id:'fixture',provider:adapter.providerName,model:adapter.defaultModel,inputCostPerM:1,outputCostPerM:2,cachedInputCostPerM:0.1,active:true,effectiveFrom:0}]));
  await assert.rejects(gateway.execute({requestId:'live',correlationId:'live',tenantId:'t_live',agentType:'TutorAgent',taskType:'turn',policyVersion:'1',contextReferences:[],input:{prompt:'Hola'},constraints:{language:'es',maxOutputTokens:20,requireLiveProvider:true}}),/no admite respuestas simuladas/);
});
