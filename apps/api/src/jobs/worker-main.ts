import 'dotenv/config';
import { getDbPool, closeDbPool, assertConfiguredAppRuntimeRole } from '../db/pool.js';
import { getBoss, stopBoss } from './boss.js';
import { registerBossWorkers } from './handlers.js';
export { registerBossWorkers } from './handlers.js';
import { PlatformProbeOutboxWorker } from './platform-probe-outbox-worker.js';
import { InstitutionalOutboxDispatcher, INSTITUTIONAL_OUTBOX_EVENT_TYPES, INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES } from './institutional-outbox-dispatcher.js';
import { fingerprintLoadedModule, RUNTIME_ATTESTATION_MODULE } from '../runtime-attestation.js';
import { AUTHORING_GENERATION_RUNTIME_FINGERPRINT } from '../application/authoring/generation.service.js';
import { PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT } from '../application/authoring/pedagogical-quality.service.js';

// Azure's publisher also declares the new catalog event. This release still runs the
// previous catalog schema. Keep its existing queues and never claim imports here.
function configuredEvents(){
  const types=(process.env.OUTBOX_EVENT_TYPES||'').split(',').map(value=>value.trim()).filter(Boolean);
  if(process.env.PLATFORM_PROBE_WORKER==='true'||!types.includes('curriculum_import'))return types;
  const supported=types.filter(type=>type!=='curriculum_import');
  if(!supported.length)throw new Error('No hay colas compatibles con esta versión del catálogo.');
  return supported;
}
const WORKER_RUNTIME_ATTESTATION = Object.freeze({
  role: process.env.PLATFORM_PROBE_WORKER === 'true' ? 'platform-probe-worker' : 'authoring-worker',
  processId: process.pid,
  processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  institutionalTenantDiscovery: process.env.PLATFORM_PROBE_WORKER !== 'true',
  eventTypes: configuredEvents(),
  modules: [fingerprintLoadedModule(import.meta.url), RUNTIME_ATTESTATION_MODULE,
    AUTHORING_GENERATION_RUNTIME_FINGERPRINT, PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT]
});

let isShuttingDown = false;
let outboxWorker: { start():void; stop():void } | null = null;

async function bootstrapWorker() {
  console.log('[Worker Service] Iniciando servicio de trabajadores asíncronos y outbox...');
  console.log(JSON.stringify({ event: 'runtime_attestation', ...WORKER_RUNTIME_ATTESTATION }));
  
  const pool = getDbPool();
  await assertConfiguredAppRuntimeRole(pool);
  const boss = getBoss();

  await boss.start();
  console.log('[Worker Service] pg-boss iniciado.');

  const tenantId=process.env.OUTBOX_TENANT_ID||undefined;
  const eventTypes=configuredEvents();
  const platformProbeMode=process.env.PLATFORM_PROBE_WORKER==='true';
  if(platformProbeMode&&(tenantId||eventTypes.length!==1||eventTypes[0]!=='platform_ai_connection_probe'))
    throw new Error('El worker global solo admite platform_ai_connection_probe y no admite tenant fijo.');
  if(!platformProbeMode&&tenantId)throw new Error('OUTBOX_TENANT_ID quedó deprecado; el worker institucional descubre todos los tenants activos.');
  const institutionalEvents=eventTypes.length?eventTypes:INSTITUTIONAL_OUTBOX_DEFAULT_EVENT_TYPES.filter(type=>
    type!=='knowledge_embedding'||process.env.KNOWLEDGE_HYBRID_ENABLED==='true');
  if(!platformProbeMode&&institutionalEvents.some(type=>!INSTITUTIONAL_OUTBOX_EVENT_TYPES.includes(type as any)))
    throw new Error('OUTBOX_EVENT_TYPES incluye tipos no autorizados para el worker institucional.');
  const queuePrefix=process.env.OUTBOX_QUEUE_PREFIX||'';
  await registerBossWorkers(boss,{eventTypes:platformProbeMode?eventTypes:institutionalEvents,queuePrefix,
    localConcurrency:Number(process.env.WORKER_LOCAL_CONCURRENCY||2)});
  console.log('[Worker Service] Manejadores de tareas registrados en pg-boss.');

  outboxWorker = platformProbeMode
    ? new PlatformProbeOutboxWorker(pool,boss,{controlSchema:process.env.PLATFORM_CONTROL_SCHEMA,queuePrefix,
      pollIntervalMs:Number(process.env.OUTBOX_POLL_INTERVAL_MS||3000),batchSize:Number(process.env.OUTBOX_BATCH_SIZE||20)})
    : new InstitutionalOutboxDispatcher(pool,boss,{
      controlSchema:process.env.PLATFORM_CONTROL_SCHEMA,queuePrefix,
      pollIntervalMs:Number(process.env.OUTBOX_POLL_INTERVAL_MS||3000),
      batchSizePerTenant:Number(process.env.OUTBOX_BATCH_SIZE||10),
      maxTenantsPerScan:Number(process.env.OUTBOX_TENANTS_PER_SCAN||25),
      eventTypes:institutionalEvents
    });

  outboxWorker.start();
  console.log('[Worker Service] OutboxWorker en ejecución.');

  // Readiness heartbeat / log
  console.log('[Worker Service] Worker listo para procesar eventos.');
}

async function shutdown(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`[Worker Service] Señal ${signal} recibida. Iniciando parada ordenada (graceful shutdown)...`);

  try {
    if (outboxWorker) {
      outboxWorker.stop();
      console.log('[Worker Service] OutboxWorker detenido.');
    }

    await stopBoss();
    console.log('[Worker Service] pg-boss detenido.');

    await closeDbPool();
    console.log('[Worker Service] Pool de base de datos cerrado.');

    console.log('[Worker Service] Parada ordenada completada con éxito.');
    process.exit(0);
  } catch (err: any) {
    console.error('[Worker Service] Error durante la parada:', err.message);
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

const isMain = process.argv[1] && (process.argv[1].endsWith('worker-main.js') || process.argv[1].endsWith('worker-main.ts'));
if (isMain) {
  bootstrapWorker().catch((err) => {
    console.error('[Worker Service] Fallo fatal en inicio de worker:', err);
    process.exit(1);
  });
}
