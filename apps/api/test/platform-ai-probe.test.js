import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const index = pair.indexOf('=');
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(pair.slice(0, index));
    else jar.set(pair.slice(0, index), pair.slice(index + 1));
  }
  return jar;
}
const cookieHeader = jar => [...jar].map(([name, value]) => `${name}=${value}`).join('; ');

test('IA04-T01 / IA02b-T01 / AP-10-05 probe global por tenant: API → outbox → runtime/gateway → ai_call', async () => {
  const original = Object.fromEntries(['DATABASE_URL','TEST_DATABASE_URL','NODE_ENV','APP_KEK','OPENAI_API_KEY','DEEPSEEK_API_KEY'].map(key => [key, process.env[key]]));
  let server;
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const scopedUrl = new URL(testUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
    process.env.DATABASE_URL = scopedUrl.href;
    process.env.TEST_DATABASE_URL = scopedUrl.href;
    process.env.NODE_ENV = 'test';
    process.env.APP_KEK = 'AP09-06-probe-fixture-encryption-key-2026';
    const { aiService } = await import('../dist/services/ai.service.js');
    assert.equal(typeof aiService.updateConfig, 'undefined', 'El probe global no requiere el writer legacy de tenant.');
    assert.equal(typeof aiService.testConnection, 'undefined', 'La prueba de proveedor debe entrar por el probe global durable.');
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool, connectionString }) => {
      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantId = `ap09probe_${suffix}`;
      const tenantIdB = `${tenantId}_b`;
      const now = Date.now();
      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'Tenant de probe AP09 A','','ACTIVE',$2,$2),($3,$3,'Tenant de probe AP09 B','','ACTIVE',$2,$2)`, [tenantId, now, tenantIdB]);

      const [{ loadPlatformConfig }, { createPlatformApp }, { bootstrapPlatformAdmin }, handlers] = await Promise.all([
        import('../dist/config/platform-config.js'), import('../dist/platform-app.js'), import('../dist/security/platform-bootstrap.service.js'),
        import('../dist/jobs/handlers.js')
      ]);
      const account = { username: `ap09probeadmin_${suffix}`, password: 'AP09-probe-global-password-2026!' };
      const origin = `http://127.0.0.1:${43000 + crypto.randomInt(1000)}`;
      const platformConfig = loadPlatformConfig({ NODE_ENV:'test', APP_KEK:process.env.APP_KEK,
        PLATFORM_DATABASE_URL:connectionString, PLATFORM_JWT_SECRET:crypto.randomBytes(40).toString('hex'),
        PLATFORM_CONTROL_SCHEMA:platformSchemaName, PLATFORM_ALLOWED_ORIGINS:origin, PLATFORM_COOKIE_SECURE:'false' });
      await bootstrapPlatformAdmin(platformPool, platformSchemaName, { action:'create', ...account });
      const app = createPlatformApp(platformPool, platformConfig);
      server = await new Promise(resolve => { const listener=app.listen(0,'127.0.0.1',()=>resolve(listener)); });
      const jar = new Map();
      async function call(path, { method='GET', body, cookies=jar, write=body!==undefined }={}) {
        const headers = new Headers({ origin, ...(body===undefined?{}:{'content-type':'application/json'}) });
        if (cookies.size) headers.set('cookie',cookieHeader(cookies));
        if (write&&cookies.has('platform_csrf')) headers.set('x-platform-csrf',cookies.get('platform_csrf'));
        const response=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method,headers,body:body===undefined?undefined:JSON.stringify(body)});
        captureCookies(response.headers,cookies);
        return {response,body:await response.json().catch(()=>null)};
      }
      const handlersBefore=handlers.getHandler('platform_ai_connection_probe');
      let clearAiRuntimeCache=()=>{};
      try {
        assert.equal((await call('/api/v1/platform/auth/login',{method:'POST',body:account})).response.status,200);
        const configPath=`/api/v1/platform/tenants/${tenantId}/ai-config`;
        const configured=await call(configPath,{method:'PATCH',body:{expectedVersion:0,activeProvider:'deepseek',
          models:{deepseek:'deepseek-chat'},credentials:{deepseek:{action:'replace',secret:'fixture-a-deepseek-key-not-for-response'}},
          quotas:{monthlyTokenLimit:200000,monthlyBudgetUsd:10,dailyTokensPerUser:100000,tokensPerMinute:100000,alertThresholdPct:80}}});
        assert.equal(configured.response.status,200,JSON.stringify(configured.body));
        assert.equal(configured.body.version,1);
        assert.equal(JSON.stringify(configured.body).includes('fixture-a-deepseek-key'),false);
        process.env.OPENAI_API_KEY='ambient-openai-key-must-not-configure-tenant';
        const probePathB=`/api/v1/platform/tenants/${tenantIdB}/ai-config/test`;
        const unconfiguredB=await call(probePathB,{method:'POST',body:{expectedVersion:0,idempotencyKey:`unconfigured-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(unconfiguredB.response.status,422,'una variable de proceso no configura la institución');
        assert.equal(unconfiguredB.body.title,'AI_PROVIDER_NOT_CONFIGURED');
        const noProbeArtifacts=await ownerPool.query(`SELECT
          (SELECT count(*)::int FROM "${platformSchemaName}".operations WHERE target_tenant_id=$1 AND action='TENANT_AI_CONNECTION_PROBE') AS operations,
          (SELECT count(*)::int FROM outbox_events WHERE tenant_id=$1 AND event_type='platform_ai_connection_probe') AS outbox,
          (SELECT count(*)::int FROM ai_quota_reservations WHERE tenant_id=$1) AS reservations,
          (SELECT count(*)::int FROM ai_calls WHERE tenant_id=$1) AS ai_calls`,[tenantIdB]);
        assert.deepEqual(noProbeArtifacts.rows[0],{operations:0,outbox:0,reservations:0,ai_calls:0},
          'la consulta de configuración ausente no crea operación, outbox, reserva ni ai_call');
        const configuredB=await call(`/api/v1/platform/tenants/${tenantIdB}/ai-config`,{method:'PATCH',body:{expectedVersion:0,activeProvider:'openai',
          models:{openai:'gpt-4o-mini'},credentials:{openai:{action:'replace',secret:'fixture-b-openai-key-not-for-response'}},
          quotas:{monthlyTokenLimit:200000,monthlyBudgetUsd:10,dailyTokensPerUser:100000,tokensPerMinute:100000,alertThresholdPct:80}}});
        assert.equal(configuredB.response.status,200,JSON.stringify(configuredB.body));
        assert.equal(configuredB.body.version,1);
        assert.equal(JSON.stringify(configuredB.body).includes('fixture-b-openai-key'),false);
        const probePath=`/api/v1/platform/tenants/${tenantId}/ai-config/test`;
        const idempotencyKey=`ap09-probe-${crypto.randomBytes(12).toString('hex')}`;
        const started=await call(probePath,{method:'POST',body:{expectedVersion:1,idempotencyKey}});
        assert.equal(started.response.status,202,JSON.stringify(started.body));
        assert.equal(started.body.status,'PENDING');
        assert.equal(started.response.headers.get('cache-control'),'no-store');
        const replay=await call(probePath,{method:'POST',body:{expectedVersion:1,idempotencyKey}});
        assert.equal(replay.response.status,202);
        assert.equal(replay.body.operationId,started.body.operationId,'replay devuelve la operación original');
        const conflict=await call(probePath,{method:'POST',body:{expectedVersion:2,idempotencyKey}});
        assert.equal(conflict.response.status,409,'la misma clave no puede representar otra revisión');
        const stale=await call(probePath,{method:'POST',body:{expectedVersion:2,idempotencyKey:`stale-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(stale.response.status,409,'rechaza una revisión anterior a la configuración guardada');
        const startedB=await call(probePathB,{method:'POST',body:{expectedVersion:1,idempotencyKey:`ap09-probe-b-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(startedB.response.status,202,JSON.stringify(startedB.body));
        assert.equal(started.body.provider,'deepseek');
        assert.equal(started.body.model,'deepseek-chat');
        assert.equal(startedB.body.provider,'openai');
        assert.equal(startedB.body.model,'gpt-4o-mini');
        assert.equal((await call(`/api/v1/platform/tenants/${tenantId}/ai-config/tests/${started.body.operationId}`,{cookies:new Map()})).response.status,401);

        let providerCalls=0,failNext=false;
        const dispatches=[];
        const { AiRuntime }=await import('../dist/services/ai-runtime.js');
        clearAiRuntimeCache=()=>AiRuntime.clearCache();
        AiRuntime.clearCache();
        const runtimeA=await AiRuntime.forTenant(tenantId,true);
        const runtimeB=await AiRuntime.forTenant(tenantIdB,true);
        assert.equal(runtimeA.config.deepseekApiKey,'fixture-a-deepseek-key-not-for-response');
        assert.equal(runtimeA.config.openaiApiKey,'');
        assert.equal(runtimeA.provider.providerName,'deepseek');
        assert.equal(runtimeA.provider.defaultModel,'deepseek-chat');
        assert.equal(runtimeB.config.openaiApiKey,'fixture-b-openai-key-not-for-response');
        assert.equal(runtimeB.config.deepseekApiKey,'');
        assert.equal(runtimeB.provider.providerName,'openai');
        assert.equal(runtimeB.provider.defaultModel,'gpt-4o-mini');
        let gatewayError;
        const dispatchA=runtimeA.gateway.dispatch.bind(runtimeA.gateway);
        runtimeA.gateway.dispatch=async(...args)=>{try{return await dispatchA(...args);}catch(error){gatewayError={name:error?.name,code:error?.code,message:error?.message};throw error;}};
        const fixtureComplete=(tenant,provider,model,isTenantA)=>async()=>{
          providerCalls++;
          dispatches.push({tenantId:tenant,provider,model});
          if(isTenantA&&failNext){failNext=false;throw Object.assign(new Error('fixture timeout'),{code:'TIMEOUT'});}
          return{text:'Prueba recibida',inputTokens:19,outputTokens:4,cachedTokens:0,latencyMs:3,simulated:true,finishReason:'stop'};
        };
        runtimeA.provider.complete=fixtureComplete(tenantId,runtimeA.provider.providerName,runtimeA.provider.defaultModel,true);
        runtimeB.provider.complete=fixtureComplete(tenantIdB,runtimeB.provider.providerName,runtimeB.provider.defaultModel,false);
        const { createPlatformAiProbeJobHandler }=await import('../dist/jobs/platform-ai-probe-handler.js');
        const probeHandler=createPlatformAiProbeJobHandler({pool:ownerPool,controlSchema:platformSchemaName});
        handlers.registerHandler('platform_ai_connection_probe',probeHandler);
        const queued=[];const callbacks=new Map();
        const boss={async createQueue(){},async work(name,_options,callback){callbacks.set(name,callback);},async send(queue,data,options){queued.push({queue,data,options});return options.id;},async cancel(){}};
        const queuePrefix=`ap09probe_${suffix}_`;
        await handlers.registerBossWorkers(boss,{eventTypes:['platform_ai_connection_probe'],queuePrefix,pool:ownerPool,availabilityPollIntervalMs:25,localConcurrency:2});
        const { PlatformProbeOutboxWorker }=await import('../dist/jobs/platform-probe-outbox-worker.js');
        const worker=new PlatformProbeOutboxWorker(ownerPool,boss,{controlSchema:platformSchemaName,queuePrefix});
        assert.equal(await worker.processBatch(),2,'el dispatcher global aislado publica eventos probe de tenants A y B');
        assert.equal(queued.length,2);
        assert.equal(new Set(queued.map(item=>item.data.tenantId)).size,2,'cada tenant se procesa con su contexto RLS');
        assert.equal(JSON.stringify(queued.map(item=>item.data)).includes('fixture-a-deepseek-key'),false,'los eventos no llevan la clave de A');
        assert.equal(JSON.stringify(queued.map(item=>item.data)).includes('fixture-b-openai-key'),false,'los eventos no llevan la clave de B');
        const callback=callbacks.get(`${queuePrefix}platform_ai_connection_probe`);
        const job={id:'ap09-probe-job',data:queued.find(item=>item.data.tenantId===tenantId).data};
        const workerResult=await callback(job);
        const receiptAfterDispatch=await call(`/api/v1/platform/tenants/${tenantId}/ai-config/tests/${started.body.operationId}`);
        assert.equal(workerResult.status,'COMPLETED',JSON.stringify({workerResult,receipt:receiptAfterDispatch.body,gatewayError}));
        assert.equal(providerCalls,1);
        const receipt=receiptAfterDispatch;
        assert.equal(receipt.response.status,200,JSON.stringify(receipt.body));
        assert.equal(receipt.body.status,'COMPLETED');
        assert.equal(receipt.body.simulated,true);
        assert.equal(receipt.body.provider,'deepseek');
        assert.equal(receipt.body.model,'deepseek-chat');
        assert.equal(JSON.stringify(receipt.body).includes('dispatchState'),false,'el recibo público no expone leasing interno');
        assert.equal(JSON.stringify(receipt.body).includes('fixture-a-deepseek-key'),false);
        const callRows=await ownerPool.query(`SELECT user_id,session_id,agent_type,provider,model,request_id,correlation_id,workflow_id,workflow_type,simulated,call_status
          FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2`,[tenantId,started.body.operationId]);
        assert.equal(callRows.rows.length,1);
        assert.equal(callRows.rows[0].user_id,null);assert.equal(callRows.rows[0].session_id,null);
        assert.equal(callRows.rows[0].agent_type,'PlatformAdminAgent');assert.equal(callRows.rows[0].simulated,true);
        assert.equal(callRows.rows[0].call_status,'COMPLETED');
        assert.equal(callRows.rows[0].request_id,started.body.operationId);
        const reservation=await ownerPool.query('SELECT status,quota_purpose FROM ai_quota_reservations WHERE tenant_id=$1 AND reservation_id=$2',[tenantId,started.body.operationId]);
        assert.equal(reservation.rows.length,1);assert.equal(reservation.rows[0].quota_purpose,'OTHER');
        assert.equal((await ownerPool.query('SELECT status FROM outbox_events WHERE tenant_id=$1 AND id=$2',[tenantId,queued.find(item=>item.data.tenantId===tenantId).data.eventId])).rows[0].status,'PUBLISHED');
        const duplicate=await callback(job);
        assert.equal(duplicate.replayed,true);assert.equal(providerCalls,1);
        assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2',[tenantId,started.body.operationId])).rows[0].n,1);

        const jobB={id:'ap09-probe-job-b',data:queued.find(item=>item.data.tenantId===tenantIdB).data};
        const workerResultB=await callback(jobB);
        const receiptB=await call(`/api/v1/platform/tenants/${tenantIdB}/ai-config/tests/${startedB.body.operationId}`);
        assert.equal(workerResultB.status,'COMPLETED',JSON.stringify({workerResultB,receipt:receiptB.body}));assert.equal(providerCalls,2);
        assert.equal(receiptB.body.status,'COMPLETED',JSON.stringify(receiptB.body));
        assert.equal(receiptB.body.provider,'openai');
        assert.equal(receiptB.body.model,'gpt-4o-mini');
        assert.equal(JSON.stringify(receiptB.body).includes('fixture-b-openai-key'),false);
        assert.deepEqual(dispatches.slice(0,2),[
          {tenantId,provider:'deepseek',model:'deepseek-chat'},
          {tenantId:tenantIdB,provider:'openai',model:'gpt-4o-mini'}
        ]);
        assert.equal((await ownerPool.query('SELECT count(*)::int AS n FROM ai_calls WHERE tenant_id=$1 AND workflow_id=$2',[tenantIdB,startedB.body.operationId])).rows[0].n,1);

        failNext=true;
        const timeoutStart=await call(probePath,{method:'POST',body:{expectedVersion:1,idempotencyKey:`timeout-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(timeoutStart.response.status,202);
        assert.equal(await worker.processBatch(),1);
        const timeoutResult=await callback({id:'ap09-probe-timeout-job',data:queued[2].data});
        assert.equal(timeoutResult.status,'UNKNOWN');
        assert.equal(providerCalls,3);
        const timeoutReceipt=await call(`/api/v1/platform/tenants/${tenantId}/ai-config/tests/${timeoutStart.body.operationId}`);
        assert.equal(timeoutReceipt.body.status,'UNKNOWN');assert.equal(timeoutReceipt.body.resultCode,'PROVIDER_OUTCOME_UNKNOWN');
        assert.match(timeoutReceipt.body.message,/no se repetirá automáticamente/);
        assert.equal(await callback({id:'ap09-probe-timeout-replay',data:queued[1].data}).then(value=>value.replayed),true);
        assert.equal(providerCalls,3,'un resultado incierto nunca provoca un reintento con coste');

        // Quota is checked in the real gateway, before the fixture adapter can run.
        await ownerPool.query(`UPDATE tenant_ai_configs SET purpose_quota_limits=$2::jsonb WHERE tenant_id=$1`,[tenantId,JSON.stringify({
          TUTOR_OPEN:{monthlyTokenLimit:10000,monthlyBudgetUsd:1,dailyTokensPerUser:10000},WORKSHOP_EVALUATION:{monthlyTokenLimit:10000,monthlyBudgetUsd:1,dailyTokensPerUser:10000},
          AUTHORING:{monthlyTokenLimit:10000,monthlyBudgetUsd:1,dailyTokensPerUser:10000},TEACHER_TESTING:{monthlyTokenLimit:10000,monthlyBudgetUsd:1,dailyTokensPerUser:10000},
          OTHER:{monthlyTokenLimit:1,monthlyBudgetUsd:1,dailyTokensPerUser:10000}})]);
        const quotaStart=await call(probePath,{method:'POST',body:{expectedVersion:1,idempotencyKey:`quota-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(quotaStart.response.status,202);
        assert.equal(await worker.processBatch(),1);
        const quotaJob=queued[3];
        const quotaResult=await callback({id:'ap09-probe-quota-job',data:quotaJob.data});
        assert.equal(quotaResult.status,'FAILED');assert.equal(providerCalls,3,'cuota falla antes de una nueva llamada al proveedor');
        const quotaReceipt=await call(`/api/v1/platform/tenants/${tenantId}/ai-config/tests/${quotaStart.body.operationId}`);
        assert.equal(quotaReceipt.body.resultCode,'QUOTA_EXCEEDED');
        assert.match(quotaReceipt.body.message,/cuota disponible/);
        assert.equal(JSON.stringify(quotaReceipt.body).includes('dispatchState'),false);

        const staleStart=await call(probePath,{method:'POST',body:{expectedVersion:1,idempotencyKey:`stale-worker-${crypto.randomBytes(12).toString('hex')}`}});
        assert.equal(staleStart.response.status,202);
        const revisionBump=await call(configPath,{method:'PATCH',body:{expectedVersion:1,temperature:0.41}});
        assert.equal(revisionBump.response.status,200);assert.equal(revisionBump.body.version,2);
        const configBAfterAUpdate=await call(`/api/v1/platform/tenants/${tenantIdB}/ai-config`);
        assert.equal(configBAfterAUpdate.body.version,1,'una revisión de A no altera la configuración versionada de B');
        assert.equal(configBAfterAUpdate.body.activeProvider,'openai');
        assert.equal(await worker.processBatch(),1);
        const staleResult=await callback({id:'ap09-probe-stale-job',data:queued[4].data});
        assert.equal(staleResult.status,'FAILED');
        assert.equal(providerCalls,3,'la configuración cambió antes del dispatch; el adaptador no se invoca');
        const staleReceipt=await call(`/api/v1/platform/tenants/${tenantId}/ai-config/tests/${staleStart.body.operationId}`);
        assert.equal(staleReceipt.body.status,'FAILED');assert.equal(staleReceipt.body.resultCode,'AI_CONFIG_STALE');
      } finally {
        handlers.registerHandler('platform_ai_connection_probe',handlersBefore);
        clearAiRuntimeCache();
        server?.closeAllConnections?.();
        if(server?.listening)await new Promise(resolve=>server.close(resolve));
      }
    });
  });
  for(const [key,value] of Object.entries(original)){if(value===undefined)delete process.env[key];else process.env[key]=value;}
});
