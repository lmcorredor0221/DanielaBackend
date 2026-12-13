import { seedTenantAiConfig } from './helpers/tenant-ai-config.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { once } from 'node:events';
import { withTestDb } from './helpers/db.js';

const TEST_URL = process.env.TEST_DATABASE_URL;
const usage = {
  prompt_tokens: 17,
  completion_tokens: 9,
  total_tokens: 26,
  prompt_tokens_details: { cached_tokens: 5 }
};
const reviewUsage=structuredClone(usage);
const reviewText=JSON.stringify({review:{status:'PASS',issues:[]}});

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test('TT11 L1/L2/L4: cuota, atribución por etapa, comparación de modalidades y cancelación por API', { timeout: 180000 }, async t => {
  const originalEnv = { ...process.env };
  const plans = [];
  const providerRequests = [];
  const gates = [];
  let providerServer;
  let apiServer;
  let aiService;
  let AiRuntime;
  let originalCreateAdapter;
  let closeDbPool;

  try {
    await withTestDb(async (pool, { schemaName }) => {
      const scopedUrl = new URL(TEST_URL);
      scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
      Object.assign(process.env, {
        NODE_ENV: 'test', DATABASE_URL: scopedUrl.toString(), TEST_DATABASE_URL: scopedUrl.toString(),
        AUTH_MODE: 'local', AI_MODE: 'live', AI_CALL_USAGE_SOURCE: 'FIXTURE', ENABLE_DEMO_ENDPOINTS: 'false',
        OPENAI_API_KEY: '', DEEPSEEK_API_KEY: '', GEMINI_API_KEY: '', SMTP_HOST: '',
        JWT_SECRET: 'isolated_jwt_secret_for_budget_tests',
        SESSION_SECRET: 'isolated_session_secret_for_budget_tests',
        APP_KEK: 'b'.repeat(64), JWT_KEYRING: ''
      });

      const [{ default: express }, { authoringRouter }, { problemErrorHandler }, tokenModule, sessionModule,
        aiModule, runtimeModule, { OpenAiProviderAdapter }, db] = await Promise.all([
        import('express'), import('../src/routes/authoring.routes.ts'), import('../src/http/problem.ts'),
        import('../src/security/tokens.ts'), import('../src/security/sessions.ts'), import('../src/services/ai.service.ts'),
        import('../src/services/ai-runtime.ts'), import('@plataforma/ai-gateway'), import('../src/db/pool.ts')
      ]);
      aiService = aiModule.aiService;
      AiRuntime = runtimeModule.AiRuntime;
      closeDbPool = db.closeDbPool;

      const tenantId = `tt11_budget_${crypto.randomBytes(5).toString('hex')}`;
      const teacherId = `teacher_${crypto.randomBytes(5).toString('hex')}`;
      const facultyId = `faculty_${crypto.randomBytes(5).toString('hex')}`;
      const subjectId = `subject_${crypto.randomBytes(5).toString('hex')}`;
      const sectionId = `section_${crypto.randomBytes(5).toString('hex')}`;
      const periodId = `period_${crypto.randomBytes(5).toString('hex')}`;
      const now = Date.now();

      await pool.query(
        `INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
         VALUES($1,$1,'TT11 isolated quota fixture','fixture.invalid','ACTIVE',$2,$2)`, [tenantId, now]
      );
      await pool.query(
        `INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
         VALUES($1,$2,$3,'TT11 quota teacher','docente','local','ACTIVE',$4)`,
        [teacherId, tenantId, `${teacherId}@fixture.invalid`, now]
      );
      await pool.query(
        `INSERT INTO faculties(id,tenant_id,code,name) VALUES($1,$2,$3,'TT11 test faculty')`,
        [facultyId, tenantId, facultyId]
      );
      await pool.query(
        `INSERT INTO academic_periods(id,tenant_id,name,current,start_date,end_date)
         VALUES($1,$2,'TT11 current period',TRUE,$3,$4)`, [periodId, tenantId, now - 86400000, now + 86400000]
      );
      await pool.query(
        `INSERT INTO subjects(id,tenant_id,faculty_id,code,name,credits,tutor_config,grade_level)
         VALUES($1,$2,$3,$1,'TT11 test subject',3,$4,'10')`,
        [subjectId, tenantId, facultyId, JSON.stringify({ knowledgeMode: 'HYBRID', gradeLevel: '10', tutorRules: [] })]
      );
      await pool.query(
        `INSERT INTO class_sections(id,tenant_id,subject_id,group_name,period_id,schedule,teacher_id)
         VALUES($1,$2,$3,'G1',$4,'{}',$5)`, [sectionId, tenantId, subjectId, periodId, teacherId]
      );

      const validCandidate = {
        title: 'Taller generado en fixture', objective: 'Resolver ecuaciones lineales con justificación suficiente.',
        competencyNames: ['Álgebra'], concepts: 'Ecuaciones', prereq: 'Operaciones básicas',
        outOfScope: 'Sistemas no lineales', interaction: 'Pregunta socrática antes de explicar.',
        explainWhen: 'Después de dos intentos', hintsPolicy: 'Tres ayudas graduales', maxHints: 3,
        feedback: 'Reconoce el avance y pide justificar.', adapt: 'Ajusta dificultad según autonomía.',
        evidences: 'Respuesta y razonamiento', recheck: 'Problema de transferencia sin ayuda.',
        achievement: 'Justifica correctamente', evalMode: 'Híbrida',
        exampleQ: 'Resuelve x+2=5.', exampleA: 'Resta 2 en ambos lados: x=3.',
        rubricCriteria: [{ id: 'c1', name: 'Resolución', weight: 100, desc: 'Procedimiento correcto.' }],
        phases: [{ name: 'Fase 1', items: [{
          question: '¿Cuánto vale x si x+2=5?', expectedAnswerRegexes: ['3'],
          hints: ['Aísla x.', 'Usa la operación inversa.', 'Comprueba el valor.'],
          explanation: 'x=3 porque 3+2=5.'
        }] }]
      };
      const validText = JSON.stringify({ reply: validCandidate });

      providerServer = http.createServer((req, res) => {
        let raw = '';
        req.on('data', chunk => { raw += chunk; });
        req.on('end', async () => {
          let requestBody;
          try { requestBody = JSON.parse(raw); } catch { requestBody = null; }
          const reviewPrompt=requestBody.messages?.find(message=>message.role==='user')?.content;
          let reviewUnit;try{reviewUnit=JSON.parse(reviewPrompt).reviewUnit}catch{}
          const isCoherenceReview=['ITEM','RELATIONS'].includes(reviewUnit?.kind);
          const plan = isCoherenceReview?{content:reviewText,usage:reviewUsage}:{...(plans.shift()||{content:validText}),usage};
          providerRequests.push({ path: req.url, body: requestBody, content: plan.content,stage:isCoherenceReview?'COHERENCE_REVIEW':'GENERATION' });
          if (plan.entered) plan.entered.resolve();
          if (plan.release) await plan.release.promise;
          if (res.destroyed) return;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { role: 'assistant', content: plan.content }, finish_reason: 'stop' }],
            usage:plan.usage
          }));
        });
      });
      const providerUrl = await listen(providerServer);

      await pool.query(
        `UPDATE ai_price_catalog
         SET input_cost_per_m=1000, output_cost_per_m=2000, cached_input_cost_per_m=100, effective_from=$1
         WHERE id='prc_openai_gpt4o_mini'`,
        [now]
      );

      originalCreateAdapter = aiService.createAdapter;
      aiService.createAdapter = () => new OpenAiProviderAdapter('fixture-api-key', 'gpt-4o-mini', `${providerUrl}/v1/chat/completions`);
      await seedTenantAiConfig(pool, tenantId, {
        activeProvider: 'openai', openaiApiKey: 'fixture-api-key', openaiModel: 'gpt-4o-mini',
        monthlyTokenLimit: 500000, tokensPerMinute: 500000, dailyTokensPerUser: 500000, monthlyBudgetUsd: 50000, forcePromptCache: false
      });
      AiRuntime.clearCache();

      tokenModule.resetKeyring();
      tokenModule.addKeyToKeyring(await tokenModule.generateKeyEntry('tt11-budget-fixture'));
      const teacherSession = await sessionModule.createSession(pool, {
        tenantId, userId: teacherId, authMethod: 'LOCAL', authPolicyVersion: 1
      });
      const accessToken = await tokenModule.signAccessToken({
        sub: teacherId, tid: tenantId, role: 'docente', sid: teacherSession.session.id
      });

      const app = express();
      app.use(express.json());
      app.use('/api/v1/authoring', authoringRouter);
      app.use(problemErrorHandler);
      apiServer = http.createServer(app);
      const apiUrl = await listen(apiServer);
      const request = async (method, path, body) => {
        const response = await fetch(`${apiUrl}/api/v1/authoring${path}`, {
          method,
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
          body: body === undefined ? undefined : JSON.stringify(body)
        });
        return { status: response.status, data: await response.json() };
      };

      const draftResponse = await request('POST', '/drafts', {
        subjectId, title: 'Taller de prueba de cuota L1',
        config: {
          schemaVersion: 2, creationMode: 'AI', title: 'Taller de prueba de cuota L1',
          objective: 'Resolver ecuaciones lineales y explicar cada transformación.',
          academicContext: { subjectId, gradeLevel: '10' },
          phases: [{ name: 'Razonamiento', items: [{
            id: 'item_l1', question: '¿Cuánto vale x en x+2=5?', expectedAnswerRegexes: ['3'],
            maxPoints: 10, hints: ['Aísla x.', 'Resta 2.', 'Comprueba x=3.'],
            explanation: 'La resta de 2 en ambos lados da x=3.'
          }] }],
          rubricCriteria: [{ id: 'criterion_l1', name: 'Procedimiento', weight: 100, desc: 'Justifica los pasos.' }]
        },
        publication: { targetSectionIds: [sectionId], dueDate: now + 86400000, weight: 100, isGraded: true, evalMode: 'Híbrida' }
      });
      assert.equal(draftResponse.status, 201, JSON.stringify(draftResponse.data));
      const draftId = draftResponse.data.draft.id;

      const rollup = async () => {
        const row = (await pool.query(
          `SELECT total_calls,total_input_tokens,total_output_tokens,total_cached_tokens,total_cost_usd
           FROM ai_usage_rollups WHERE tenant_id=$1`, [tenantId]
        )).rows[0];
        return row && {
          calls: Number(row.total_calls), input: Number(row.total_input_tokens),
          output: Number(row.total_output_tokens), cached: Number(row.total_cached_tokens), cost: Number(row.total_cost_usd)
        };
      };
      const aiCallCount = async () => Number((await pool.query(
        'SELECT count(*) FROM ai_calls WHERE tenant_id=$1', [tenantId]
      )).rows[0].count);

      // Public HTTP schedules work; the isolated worker executes it explicitly.
      // HINTS isolates gateway accounting from the separately tested full design pipeline.
      const {AuthoringGenerationService}=await import('../src/application/authoring/generation.service.ts');
      const worker=new AuthoringGenerationService(pool);
      const start=async instruction=>request('POST',`/drafts/${draftId}/generate`,{scope:'HINTS',instruction,idempotencyKey:instruction});
      const drain=async accepted=>{assert.equal(accepted.status,202,JSON.stringify(accepted.data));
        await worker.runQueuedOperation(tenantId,accepted.data.operation.id);
        return request('GET',`/operations/${accepted.data.operation.id}`);};
      const firstInput={scope:'HINTS',instruction:'Primera generación L1',idempotencyKey:'first_'+tenantId};
      const accepted=await request('POST',`/drafts/${draftId}/generate`,firstInput);
      assert.equal(providerRequests.length,0,'Enqueue no despacha al proveedor.');
      const first=await drain(accepted);
      assert.equal(first.data.operation.status,'COMPLETED',JSON.stringify(first.data));
      assert.equal(providerRequests.length,3,'Una pregunta requiere generación, revisión local y control de relaciones.');
      const firstRollup=await rollup();
      assert.deepEqual(firstRollup,{calls:3,input:51,output:27,cached:15,cost:0.0915});
      for(const [key,value] of Object.entries({promptTokens:51,completionTokens:27,cachedTokens:15,costUsd:0.0915,usageStatus:'KNOWN',usageSource:'FIXTURE'}))assert.equal(first.data.operation[key],value);
      const firstStage=(await pool.query(`SELECT task_type,workflow_id,workflow_type,usage_stage,usage_source,price_catalog_id,input_cost_per_m,output_cost_per_m,cached_input_cost_per_m FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2 AND usage_stage='GENERATION'`,[tenantId,first.data.operation.id])).rows[0];
      assert.equal(firstStage.workflow_type,'AUTHORING_GENERATION');assert.equal(firstStage.usage_stage,'GENERATION');assert.equal(firstStage.usage_source,'FIXTURE');
      assert.equal(firstStage.price_catalog_id,'prc_openai_gpt4o_mini');assert.equal(Number(firstStage.input_cost_per_m),1000);assert.equal(Number(firstStage.output_cost_per_m),2000);assert.equal(Number(firstStage.cached_input_cost_per_m),100);
      const firstReplay=await request('POST',`/drafts/${draftId}/generate`,firstInput);
      assert.equal(firstReplay.status,200);assert.equal(firstReplay.data.operation.id,first.data.operation.id);assert.equal(providerRequests.length,3);assert.deepEqual(await rollup(),firstRollup);

      plans.push({content:'not-json'},{content:validText});
      const repaired=await drain(await start('Generación con reparación TT11'));
      assert.equal(repaired.data.operation.status,'COMPLETED',JSON.stringify(repaired.data));assert.equal(repaired.data.operation.repaired,true);
      assert.equal(repaired.data.operation.promptTokens,68);assert.equal(repaired.data.operation.completionTokens,36);assert.equal(repaired.data.operation.costUsd,0.122);
      const repairStages=(await pool.query(`SELECT usage_stage,request_id,estimated_cost_usd FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2 ORDER BY usage_stage`,[tenantId,repaired.data.operation.id])).rows;
      assert.deepEqual(repairStages.map(r=>r.usage_stage).sort(),['COHERENCE_REVIEW','COHERENCE_REVIEW','GENERATION','REPAIR']);assert.equal(new Set(repairStages.map(r=>r.request_id)).size,4);
      assert.deepEqual(await rollup(),{calls:7,input:119,output:63,cached:35,cost:0.2135});

      plans.push({content:'not-json'},{content:'still-not-json'});
      const invalid=await drain(await start('Formato inválido tras reparación'));
      assert.equal(invalid.data.operation.status,'FAILED');assert.equal(invalid.data.operation.promptTokens,34);assert.equal(invalid.data.operation.costUsd,0.061);
      assert.deepEqual(await rollup(),{calls:9,input:153,output:81,cached:45,cost:0.2745});
      await seedTenantAiConfig(pool, tenantId,{monthlyTokenLimit:10,monthlyBudgetUsd:50000});
      const beforeRejectedQuota=await rollup();const rejected=await drain(await start('Cuota agotada'));
      assert.equal(rejected.data.operation.status,'FAILED',JSON.stringify(rejected.data));
      assert.match(rejected.data.operation.errorMessage,/cuota|quota|presupuesto|límite/i);assert.equal(providerRequests.length,9);assert.deepEqual(await rollup(),beforeRejectedQuota);
      await seedTenantAiConfig(pool, tenantId,{monthlyTokenLimit:500000,monthlyBudgetUsd:50000});

      const cancelEntered=deferred(),cancelRelease=deferred();gates.push(cancelRelease);
      plans.push({content:'not-json',entered:cancelEntered,release:cancelRelease});
      const cancelAccepted=await start('Cancelar durante primera llamada');const cancelledWork=drain(cancelAccepted);await cancelEntered.promise;
      const cancellation=await request('POST',`/operations/${cancelAccepted.data.operation.id}/cancel`);assert.equal(cancellation.data.cancelled,true);
      cancelRelease.resolve();const cancelledGeneration=await cancelledWork;
      assert.equal(cancelledGeneration.data.operation.status,'CANCELLED');assert.equal(cancelledGeneration.data.operation.candidate,null);
      assert.equal(providerRequests.length,10,'La cancelación evita reparación y revisión posterior.');assert.deepEqual(await rollup(),{calls:10,input:170,output:90,cached:50,cost:0.305});

      const concurrentEntered=deferred(),concurrentRelease=deferred();gates.push(concurrentRelease);
      plans.push({content:validText,entered:concurrentEntered,release:concurrentRelease});
      const concurrentInput={scope:'HINTS',instruction:'Concurrente L1',idempotencyKey:'concurrent_'+tenantId};
      const joined=await Promise.all([request('POST',`/drafts/${draftId}/generate`,concurrentInput),request('POST',`/drafts/${draftId}/generate`,concurrentInput)]);
      assert.equal(joined[0].status,202);assert.equal(joined[1].status,202);assert.equal(joined[0].data.operation.id,joined[1].data.operation.id);
      const ownerWork=drain(joined[0]);await concurrentEntered.promise;
      const claimed=await worker.runQueuedOperation(tenantId,joined[1].data.operation.id);assert.equal(claimed.status,'PENDING');
      concurrentRelease.resolve();const owner=await ownerWork;assert.equal(owner.data.operation.status,'COMPLETED',JSON.stringify(owner.data));
      assert.equal(providerRequests.length,13);assert.equal(await aiCallCount(),13);assert.deepEqual(await rollup(),{calls:13,input:221,output:117,cached:65,cost:0.3965});
      const completedReplay=await request('POST',`/drafts/${draftId}/generate`,concurrentInput);assert.equal(completedReplay.data.operation.id,owner.data.operation.id);assert.equal(providerRequests.length,13);
      const lateCancel=await request('POST',`/operations/${owner.data.operation.id}/cancel`);assert.equal(lateCancel.data.cancelled,false);

      // Document inference uses the same per-call ledger and document replay reuses its candidate.
      const documentText = '# Guía L2\n¿Para qué sirve derivar una función?\nLa derivada mide la tasa instantánea de cambio y permite analizar el comportamiento local de una función.';
      const documentInput = {
        documentBase64: Buffer.from(documentText).toString('base64'),
        fileName: 'guia-l2.md', subjectId, subjectName: 'TT11 test subject',
        competencies: [{ id: 'comp_tt11_l2', name: 'Álgebra' }], knowledgeMode: 'HYBRID',
        persistChunks: true, draftId, baseRevision: 1, language: 'pt'
      };
      plans.push({ content: validText });
      const imported = await request('POST', '/parse-document', documentInput);
      assert.equal(imported.status, 200, JSON.stringify(imported.data));
      assert.ok(imported.data.operationId);
      assert.equal(imported.data.config.language, 'pt', 'La configuración inferida conserva el idioma elegido para este taller.');
      assert.ok(JSON.stringify(providerRequests.at(-1)?.body?.messages || []).includes('Idioma de conteúdo obrigatório: português'),
        'La petición del importador instruye al proveedor con el idioma del taller.');
      const importedOperation = (await pool.query(
        `SELECT prompt_tokens,completion_tokens,cached_tokens,cost_usd,usage_status,usage_source,model
         FROM authoring_operations WHERE tenant_id=$1 AND id=$2`, [tenantId, imported.data.operationId]
      )).rows[0];
      assert.equal(Number(importedOperation.prompt_tokens), usage.prompt_tokens);
      assert.equal(Number(importedOperation.completion_tokens), usage.completion_tokens);
      assert.equal(Number(importedOperation.cached_tokens), usage.prompt_tokens_details.cached_tokens);
      assert.equal(Number(importedOperation.cost_usd), 0.0305);
      assert.equal(importedOperation.usage_status, 'KNOWN');
      assert.equal(importedOperation.usage_source, 'FIXTURE');
      assert.equal(importedOperation.model, 'gpt-4o-mini');
      const documentStage = (await pool.query(
        `SELECT request_id,task_type,workflow_id,workflow_type,usage_stage,usage_source
         FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2`, [tenantId, imported.data.operationId]
      )).rows;
      assert.equal(documentStage.length, 1);
      assert.match(documentStage[0].request_id, /^req_doc_/);
      assert.equal(documentStage[0].task_type, 'curriculum_extraction');
      assert.equal(documentStage[0].workflow_type, 'AUTHORING_DOCUMENT');
      assert.equal(documentStage[0].usage_stage, 'DOCUMENT_INFERENCE');
      assert.equal(documentStage[0].usage_source, 'FIXTURE');
      assert.deepEqual(await rollup(), { calls: 14, input: 238, output: 126, cached: 70, cost: 0.427 });

      const beforeDocumentReplay = providerRequests.length;
      const replayedDocument = await request('POST', '/parse-document', documentInput);
      assert.equal(replayedDocument.status, 200, JSON.stringify(replayedDocument.data));
      assert.equal(replayedDocument.data.operationId, imported.data.operationId);
      assert.equal(replayedDocument.data.stagesReused.candidate, true);
      assert.equal(providerRequests.length, beforeDocumentReplay, 'Reutilizar candidato documental no debe volver a llamar al proveedor.');
      assert.deepEqual(await rollup(), { calls: 14, input: 238, output: 126, cached: 70, cost: 0.427 });

      // Revision and source changes produce independent document inference workflows.
      const staleImport=await request('POST','/parse-document',{...documentInput,baseRevision:2});
      assert.equal(staleImport.status,409,'Importar sobre una revisión inexistente no consume tokens');
      const beforeEdit=await request('GET',`/drafts/${draftId}`);
      const edit=await request('PUT',`/drafts/${draftId}`,{subjectId,title:beforeEdit.data.draft.title + " revisado",config:beforeEdit.data.draft.config,publication:beforeEdit.data.draft.publication,expectedRevision:beforeEdit.data.draft.revision});
      assert.equal(edit.status,200,JSON.stringify(edit.data));documentInput.baseRevision=edit.data.draft.revision;
      plans.push({ content: validText });
      const revisedImport = await request('POST', '/parse-document', { ...documentInput, baseRevision: 2 });
      assert.equal(revisedImport.status, 200, JSON.stringify(revisedImport.data));
      assert.notEqual(revisedImport.data.operationId, imported.data.operationId);
      assert.equal(revisedImport.data.sourceId, imported.data.sourceId);
      plans.push({ content: validText });
      const changedSource = await request('POST', '/parse-document', {
        ...documentInput,
        fileName: 'guia-l2-revisada.md',
        documentBase64: Buffer.from(`${documentText}\nNueva sección: criterios de comprobación.`).toString('base64')
      });
      assert.equal(changedSource.status, 200, JSON.stringify(changedSource.data));
      assert.notEqual(changedSource.data.operationId, revisedImport.data.operationId);
      assert.notEqual(changedSource.data.sourceId, revisedImport.data.sourceId);
      assert.deepEqual(await rollup(), { calls: 16, input: 272, output: 144, cached: 80, cost: 0.488 });

      // Local heuristic extraction has zero provider tokens and zero cost.
      await seedTenantAiConfig(pool, tenantId, { activeProvider: 'mock', monthlyTokenLimit: 500000, monthlyBudgetUsd: 50000 });
      AiRuntime.clearCache();
      const callsBeforeLocalDocument = providerRequests.length;
      const ledgerBeforeLocalDocument = await aiCallCount();
      const rollupBeforeLocalDocument = await rollup();
      const localText = '# Guía local L2\nDescribe el concepto de variable y su papel en una expresión algebraica.';
      const localImport = await request('POST', '/parse-document', {
        ...documentInput,
        fileName: 'guia-local-l2.md',
        documentBase64: Buffer.from(localText).toString('base64')
      });
      assert.equal(localImport.status, 200, JSON.stringify(localImport.data));
      const localOperation = (await pool.query(
        `SELECT prompt_tokens,completion_tokens,cached_tokens,cost_usd,usage_status,usage_source,model
         FROM authoring_operations WHERE tenant_id=$1 AND id=$2`, [tenantId, localImport.data.operationId]
      )).rows[0];
      assert.equal(Number(localOperation.prompt_tokens), 0);
      assert.equal(Number(localOperation.completion_tokens), 0);
      assert.equal(Number(localOperation.cached_tokens), 0);
      assert.equal(Number(localOperation.cost_usd), 0);
      assert.equal(localOperation.usage_status, 'NONE');
      assert.equal(localOperation.usage_source, 'LOCAL');
      assert.equal(localOperation.model, 'HEURISTIC');
      assert.equal(providerRequests.length, callsBeforeLocalDocument);
      assert.equal(await aiCallCount(), ledgerBeforeLocalDocument);
      assert.deepEqual(await rollup(), rollupBeforeLocalDocument);

      // L4 legacy-compatible, teacher-reviewed content comparison: one fixture and shared source.
      // Full V2 design/repair is covered by the staged authoring tests; costs here compare a selective hints edit.
      // L4 matched modality comparison: one content fixture, document source,
      // tariff snapshot and final teacher-reviewable content across all modes.
      await seedTenantAiConfig(pool, tenantId, {
        activeProvider: 'openai', openaiApiKey: 'fixture-api-key', openaiModel: 'gpt-4o-mini',
        monthlyTokenLimit: 500000, tokensPerMinute: 500000, dailyTokensPerUser: 500000, monthlyBudgetUsd: 50000, forcePromptCache: false
      });
      AiRuntime.clearCache();
      const matrixCandidate = {
        title: 'Taller común de ecuaciones lineales',
        objective: 'Resolver ecuaciones lineales y justificar cada transformación aplicada.',
        competencyNames: ['Álgebra'], concepts: 'Ecuaciones lineales', prereq: 'Operaciones básicas',
        outOfScope: 'Sistemas no lineales', interaction: 'Pregunta socrática antes de explicar.',
        explainWhen: 'Después de dos intentos', hintsPolicy: 'Tres ayudas graduales', maxHints: 3,
        feedback: 'Reconoce el avance y pide justificar.', adapt: 'Ajusta dificultad según autonomía.',
        evidences: 'Respuesta y razonamiento', recheck: 'Problema de transferencia sin ayuda.',
        achievement: 'Justifica correctamente', evalMode: 'Híbrida',
        exampleQ: 'Resuelve x+2=5.', exampleA: 'Resta 2 en ambos lados: x=3.',
        knowledgeMode: 'HYBRID', sources: 'Documento cargado: ecuaciones-comunes.md',
        rubricCriteria: [
          { id: 'matrix_c1', name: 'Resolución', weight: 60, desc: 'Aísla la variable con operaciones válidas.' },
          { id: 'matrix_c2', name: 'Justificación', weight: 40, desc: 'Explica y comprueba la solución.' }
        ],
        phases: [
          { name: 'Resolución', items: [{
            question: '¿Cuánto vale x si x + 2 = 5?', q: '¿Cuánto vale x si x + 2 = 5?',
            expectedAnswerRegexes: ['3'], expect: ['3'],
            hints: ['Aísla x.', 'Resta 2 a ambos lados.', 'Comprueba que 3 + 2 = 5.'],
            explanation: 'Al restar 2 a ambos lados se obtiene x = 3.', explain: 'Al restar 2 a ambos lados se obtiene x = 3.'
          }] },
          { name: 'Transferencia', items: [{
            question: 'Si y - 4 = 6, ¿qué valor tiene y?', q: 'Si y - 4 = 6, ¿qué valor tiene y?',
            expectedAnswerRegexes: ['10'], expect: ['10'],
            hints: ['Identifica la resta.', 'Suma 4 a ambos lados.', 'Comprueba 10 - 4 = 6.'],
            explanation: 'Al sumar 4 a ambos lados se obtiene y = 10.', explain: 'Al sumar 4 a ambos lados se obtiene y = 10.'
          }] }
        ]
      };
      const matrixText = JSON.stringify({ reply: matrixCandidate });
      const matrixDocument = '# Ecuaciones lineales\nPregunta: ¿Cuánto vale x si x + 2 = 5?\nPara despejar una variable se aplica la operación inversa en ambos lados de la igualdad y se comprueba el resultado.';
      const matrixObjective = 'Objetivo revisado por el docente: resolver y justificar las ecuaciones con operaciones inversas.';
      const matrixPublication = {
        targetSectionIds: [sectionId], dueDate: now + 86400000, weight: 100,
        isGraded: true, evalMode: 'Híbrida'
      };
      const matrixConfig = (creationMode, sourceId, base = matrixCandidate) => ({
        ...structuredClone(base), creationMode, knowledgeSourceIds: [sourceId],
        objective: matrixObjective
      });
      const createMatrixDraft = async (config, title = matrixCandidate.title) => {
        const response = await request('POST', '/drafts', {
          subjectId, title, config, publication: matrixPublication
        });
        assert.equal(response.status, 201, JSON.stringify(response.data));
        return response.data.draft;
      };
      const updateMatrixDraft = async (draft, config, title = matrixCandidate.title) => {
        const response = await request('PUT', `/drafts/${draft.id}`, {
          title, subjectId, config, publication: matrixPublication, expectedRevision: draft.revision
        });
        assert.equal(response.status, 200, JSON.stringify(response.data));
        return response.data.draft;
      };
      const projectMatrixContent = config => ({
        title: config.title,
        objective: config.objective,
        competencyNames: config.competencyNames,
        concepts: config.concepts,
        prerequisites: config.prerequisites,
        outOfScope: config.outOfScope,
        interactionPolicy: config.interactionPolicy,
        explainWhen: config.explainWhen,
        hintsPolicy: config.hintsPolicy,
        maxHints: config.maxHints,
        feedbackPolicy: config.feedbackPolicy,
        adaptationPolicy: config.adaptationPolicy,
        evidencesToCollect: config.evidencesToCollect,
        recheckExercise: config.recheckExercise,
        achievementCriterion: config.achievementCriterion,
        evalMode: config.evalMode,
        exampleQ: config.exampleQ,
        exampleA: config.exampleA,
        knowledgeMode: config.knowledgeMode,
        sources: config.sources,
        knowledgeSourceIds: [...(config.knowledgeSourceIds || [])].sort(),
        rubricCriteria: (config.rubricCriteria || []).map(row => ({ id: row.id, name: row.name, weight: row.weight, desc: row.desc })),
        phases: (config.phases || []).map(phase => ({
          name: phase.name,
          items: (phase.items || []).map(item => ({
            question: item.question,
            expectedAnswerRegexes: item.expectedAnswerRegexes,
            hints: item.hints,
            explanation: item.explanation
          }))
        }))
      });
      const captureMatrixUsage = async (mode, providerStart, operationIds) => {
        const rows = operationIds.length ? (await pool.query(
          `SELECT workflow_type,usage_stage,COUNT(*)::int AS calls,
                  SUM(input_tokens)::int AS input_tokens,SUM(output_tokens)::int AS output_tokens,
                  SUM(cached_tokens)::int AS cached_tokens,SUM(estimated_cost_usd)::numeric AS cost_usd,
                  AVG(latency_ms)::numeric AS average_latency_ms
           FROM ai_calls WHERE tenant_id=$1 AND workflow_id=ANY($2::varchar[])
           GROUP BY workflow_type,usage_stage ORDER BY workflow_type,usage_stage`, [tenantId, operationIds]
        )).rows : [];
        const logicalRows = operationIds.length ? (await pool.query(
          `SELECT scope,status,usage_status,usage_source,COUNT(*)::int AS operations,
                  SUM(prompt_tokens)::int AS input_tokens,SUM(completion_tokens)::int AS output_tokens,
                  SUM(cached_tokens)::int AS cached_tokens,SUM(cost_usd)::numeric AS cost_usd,
                  AVG(duration_ms)::numeric AS average_duration_ms
           FROM authoring_operations WHERE tenant_id=$1 AND id=ANY($2::varchar[])
           GROUP BY scope,status,usage_status,usage_source ORDER BY scope,status,usage_status`, [tenantId, operationIds]
        )).rows : [];
        return {
          mode,
          physicalProviderCalls: providerRequests.length - providerStart,
          ledgerCalls: rows.reduce((sum, row) => sum + Number(row.calls), 0),
          logicalOperations: logicalRows.reduce((sum, row) => sum + Number(row.operations), 0),
          inputTokens: rows.reduce((sum, row) => sum + Number(row.input_tokens || 0), 0),
          outputTokens: rows.reduce((sum, row) => sum + Number(row.output_tokens || 0), 0),
          cachedTokens: rows.reduce((sum, row) => sum + Number(row.cached_tokens || 0), 0),
          costUsd: rows.reduce((sum, row) => sum + Number(row.cost_usd || 0), 0),
          averageLatencyMs: rows.length ? Number((rows.reduce((sum, row) => sum + Number(row.average_latency_ms || 0), 0) / rows.length).toFixed(2)) : null,
          stages: rows.map(row => ({
            workflowType: row.workflow_type, stage: row.usage_stage, calls: Number(row.calls),
            inputTokens: Number(row.input_tokens || 0), outputTokens: Number(row.output_tokens || 0),
            cachedTokens: Number(row.cached_tokens || 0), costUsd: Number(row.cost_usd || 0),
            averageLatencyMs: Number(row.average_latency_ms || 0)
          }))
        };
      };

      // DOCUMENT establishes the shared source and candidate; its inference is the mode's one call.
      const documentDraft = await createMatrixDraft({ creationMode: 'DOCUMENT', phases: [] }, 'Importación del documento común');
      const documentProviderStart = providerRequests.length;
      plans.push({ content: matrixText });
      const matrixImported = await request('POST', '/parse-document', {
        documentBase64: Buffer.from(matrixDocument).toString('base64'),
        fileName: 'ecuaciones-comunes.md', subjectId, subjectName: 'TT11 test subject',
        competencies: [{ id: 'comp_tt11_matrix', name: 'Álgebra' }], knowledgeMode: 'HYBRID',
        persistChunks: true, draftId: documentDraft.id, baseRevision: documentDraft.revision
      });
      assert.equal(matrixImported.status, 200, JSON.stringify(matrixImported.data));
      assert.equal(matrixImported.data.extractionMethod, 'LLM');
      assert.ok(matrixImported.data.operationId);
      const sourceId = matrixImported.data.sourceId;
      assert.ok(sourceId);
      const documentReviewed = await updateMatrixDraft(
        documentDraft,
        matrixConfig('DOCUMENT',sourceId),
        matrixImported.data.config.title
      );
      const documentUsage = await captureMatrixUsage('DOCUMENT', documentProviderStart, [matrixImported.data.operationId]);
      assert.deepEqual({ physical: documentUsage.physicalProviderCalls, ledger: documentUsage.ledgerCalls, input: documentUsage.inputTokens, output: documentUsage.outputTokens, cached: documentUsage.cachedTokens, cost: documentUsage.costUsd },
        { physical: 1, ledger: 1, input: usage.prompt_tokens, output: usage.completion_tokens, cached: usage.prompt_tokens_details.cached_tokens, cost: 0.0305 });
      assert.equal(documentUsage.logicalOperations, 1);

      // MANUAL saves the same reviewed content and source with no LLM or logical operation.
      const manualStart = providerRequests.length;
      const manualDraft = await createMatrixDraft(matrixConfig('MANUAL', sourceId));
      const manualUsage = await captureMatrixUsage('MANUAL', manualStart, []);
      assert.equal(manualUsage.physicalProviderCalls, 0);
      assert.equal(manualUsage.ledgerCalls, 0);
      assert.equal(manualUsage.logicalOperations, 0);

      // Selective AI generation compares per-call costs on identical inputs; the staged FULL workflow has separate contract tests.
      const aiDraft = await createMatrixDraft(matrixConfig('AI',sourceId));
      const aiProviderStart = providerRequests.length;
      plans.push({ content: matrixText });
      const generatedMatrix = await drain(await request('POST', `/drafts/${aiDraft.id}/generate`, {
        scope: 'HINTS', instruction: 'Genera el contenido común de la matriz L4.', idempotencyKey: `l4-ai_${tenantId}`
      }));
      assert.equal(generatedMatrix.status, 200, JSON.stringify(generatedMatrix.data));
      assert.equal(generatedMatrix.data.operation.status, 'COMPLETED');
      const appliedAi = await request('POST', `/operations/${generatedMatrix.data.operation.id}/apply`, {
        draftId: aiDraft.id, expectedRevision: aiDraft.revision
      });
      assert.equal(appliedAi.status, 200, JSON.stringify(appliedAi.data));
      const aiReviewed = await updateMatrixDraft(appliedAi.data.draft,
        { ...appliedAi.data.draft.config, objective: matrixObjective });
      const aiUsage = await captureMatrixUsage('AI', aiProviderStart, [generatedMatrix.data.operation.id]);
      assert.equal(aiUsage.physicalProviderCalls, 4);
      assert.equal(aiUsage.ledgerCalls, 4);
      assert.equal(aiUsage.logicalOperations, 1);

      // MIXED imports the same document, records a teacher edit, and selectively regenerates hints while locking it.
      const mixedDraft = await createMatrixDraft({ creationMode: 'DOCUMENT', phases: [] }, 'Contenido mixto común');
      const mixedProviderStart = providerRequests.length;
      plans.push({ content: matrixText });
      const mixedImport = await request('POST', '/parse-document', {
        documentBase64: Buffer.from(matrixDocument).toString('base64'),
        fileName: 'ecuaciones-comunes.md', subjectId, subjectName: 'TT11 test subject',
        competencies: [{ id: 'comp_tt11_matrix', name: 'Álgebra' }], knowledgeMode: 'HYBRID',
        persistChunks: true, draftId: mixedDraft.id, baseRevision: mixedDraft.revision
      });
      assert.equal(mixedImport.status, 200, JSON.stringify(mixedImport.data));
      assert.equal(mixedImport.data.sourceId, sourceId, 'Las modalidades deben compartir la misma fuente documental.');
      const mixedEdited = await updateMatrixDraft(mixedDraft,
        matrixConfig('DOCUMENT',sourceId), mixedImport.data.config.title);
      assert.equal(mixedEdited.config.objective, matrixObjective, 'La edición manual debe conservarse en el borrador mixto.');
      plans.push({ content: matrixText });
      const mixedGenerated = await drain(await request('POST', `/drafts/${mixedDraft.id}/generate`, {
        scope: 'HINTS', lockedFields: ['objective'], instruction: 'Regenera las pistas graduales de la matriz común.',
        idempotencyKey: `l4-mixed_${tenantId}`
      }));
      assert.equal(mixedGenerated.status, 200, JSON.stringify(mixedGenerated.data));
      assert.equal(mixedGenerated.data.operation.status, 'COMPLETED',JSON.stringify(mixedGenerated.data.operation));
      assert.deepEqual(mixedGenerated.data.operation.lockedFields, ['objective']);
      const appliedMixed = await request('POST', `/operations/${mixedGenerated.data.operation.id}/apply`, {
        draftId: mixedDraft.id, expectedRevision: mixedEdited.revision
      });
      assert.equal(appliedMixed.status, 200, JSON.stringify(appliedMixed.data));
      const mixedUsage = await captureMatrixUsage('MIXED', mixedProviderStart, [mixedImport.data.operationId, mixedGenerated.data.operation.id]);
      assert.equal(mixedUsage.physicalProviderCalls, 5);
      assert.equal(mixedUsage.ledgerCalls, 5);
      assert.equal(mixedUsage.logicalOperations, 2);

      const matrixSnapshots = {
        MANUAL: projectMatrixContent(manualDraft.config),
        DOCUMENT: projectMatrixContent(documentReviewed.config),
        AI: projectMatrixContent(aiReviewed.config),
        MIXED: projectMatrixContent(appliedMixed.data.draft.config)
      };
      const matrixDrafts = {
        MANUAL: manualDraft,
        DOCUMENT: documentReviewed,
        AI: aiReviewed,
        MIXED: appliedMixed.data.draft
      };
      const matrixHashes = Object.fromEntries(Object.entries(matrixSnapshots).map(([mode, snapshot]) => [
        mode, crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex')
      ]));
      const policyHashes = Object.fromEntries(Object.entries(matrixDrafts).map(([mode, draft]) => [
        mode, crypto.createHash('sha256').update(JSON.stringify({
          publication: draft.publication,
          assessmentPolicy: draft.contextSnapshot?.policy ?? null
        })).digest('hex')
      ]));
      for (const snapshot of Object.values(matrixSnapshots)) assert.deepEqual(snapshot, matrixSnapshots.MANUAL);
      assert.equal(new Set(Object.values(matrixHashes)).size, 1, 'Todas las modalidades deben terminar con el mismo snapshot revisable.');
      assert.equal(new Set(Object.values(policyHashes)).size, 1, 'Las modalidades deben compartir publicación y política de evaluación.');
      assert.equal(manualDraft.config.creationMode, 'MANUAL');
      assert.equal(documentReviewed.config.creationMode, 'DOCUMENT');
      assert.equal(aiReviewed.config.creationMode, 'AI');
      assert.equal(appliedMixed.data.draft.config.creationMode, 'DOCUMENT');
      const matrixUsage = [documentUsage, manualUsage, aiUsage, mixedUsage];

      const usageByStage = (await pool.query(
        `SELECT workflow_type,usage_stage,provider,model,price_catalog_id,price_effective_from,
                input_cost_per_m,output_cost_per_m,cached_input_cost_per_m,
                COUNT(*)::int AS calls,SUM(input_tokens)::int AS input_tokens,
                SUM(output_tokens)::int AS output_tokens,SUM(cached_tokens)::int AS cached_tokens,
                SUM(estimated_cost_usd)::numeric AS cost_usd,AVG(latency_ms)::numeric AS average_latency_ms
         FROM ai_calls WHERE tenant_id=$1
         GROUP BY workflow_type,usage_stage,provider,model,price_catalog_id,price_effective_from,
                  input_cost_per_m,output_cost_per_m,cached_input_cost_per_m
         ORDER BY workflow_type,usage_stage`, [tenantId]
      )).rows;
      const logicalOperations = (await pool.query(
        `SELECT scope,status,usage_status,usage_source,COUNT(*)::int AS operations,
                SUM(prompt_tokens)::int AS input_tokens,SUM(completion_tokens)::int AS output_tokens,
                SUM(cached_tokens)::int AS cached_tokens,SUM(cost_usd)::numeric AS cost_usd,
                AVG(duration_ms)::numeric AS average_duration_ms
         FROM authoring_operations WHERE tenant_id=$1
         GROUP BY scope,status,usage_status,usage_source ORDER BY scope,status,usage_status`, [tenantId]
      )).rows;

      t.diagnostic(JSON.stringify({
        schema: schemaName,
        tenant: 'random disposable fixture',
        providerCalls: providerRequests.length,
        aiCalls: await aiCallCount(),
        quotaRollup: await rollup(),
        duplicateOperationId: owner.data.operation.id,
        cancelledOperationId: cancelAccepted.data.operation.id,
        repairCallsAfterCancel: 0,
        documentReplayProviderCalls: beforeDocumentReplay,
        localDocumentProviderCalls: 0,
        stagesOnRepairedOperation: repairStages.map(row => row.usage_stage),
        l4MatchedModalities: {
          sourceId,
          sharedDocumentContentSha256: crypto.createHash('sha256').update(matrixDocument).digest('hex'),
          finalSnapshotHashes: matrixHashes,
          snapshotEqualAcrossModes: new Set(Object.values(matrixHashes)).size === 1,
          policyAndPublicationHashes: policyHashes,
          policyEqualAcrossModes: new Set(Object.values(policyHashes)).size === 1,
          pricingSnapshot: { provider: 'openai', model: 'gpt-4o-mini', priceCatalogId: 'prc_openai_gpt4o_mini', inputCostPerM: 1000, outputCostPerM: 2000, cachedInputCostPerM: 100 },
          samplesPerMode: { MANUAL: 1, DOCUMENT: 1, AI: 1, MIXED: 1 },
          usage: matrixUsage
        },
        usageByStage: usageByStage.map(row => ({
          ...row,
          inputCostPerM: row.input_cost_per_m == null ? null : Number(row.input_cost_per_m),
          outputCostPerM: row.output_cost_per_m == null ? null : Number(row.output_cost_per_m),
          cachedInputCostPerM: row.cached_input_cost_per_m == null ? null : Number(row.cached_input_cost_per_m),
          costUsd: Number(row.cost_usd), averageLatencyMs: Number(row.average_latency_ms)
        })),
        logicalOperations: logicalOperations.map(row => ({ ...row,
          inputTokens: Number(row.input_tokens), outputTokens: Number(row.output_tokens),
          cachedTokens: Number(row.cached_tokens), costUsd: Number(row.cost_usd),
          averageDurationMs: Number(row.average_duration_ms)
        })),
        operationCostAndRollupCost: { repairedOperation: repaired.data.operation.costUsd, currentRollup: (await rollup()).cost }
      }));
    });
  } finally {
    for (const gate of gates) gate.resolve();
    if (apiServer) await close(apiServer);
    if (providerServer) await close(providerServer);
    if (aiService && originalCreateAdapter) aiService.createAdapter = originalCreateAdapter;
    AiRuntime?.clearCache();
    if (closeDbPool) await closeDbPool();
    for (const key of Object.keys(process.env)) {
      if (!(key in originalEnv)) delete process.env[key];
    }
    Object.assign(process.env, originalEnv);
  }
});
