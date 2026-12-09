import 'dotenv/config';
import http from 'node:http';
import express from 'express';
import type pg from 'pg';
import { config } from './config.js';
import { getDbPool, closeDbPool } from './db/pool.js';
import { getBoss, stopBoss } from './jobs/boss.js';
import { InstitutionalOutboxDispatcher, INSTITUTIONAL_OUTBOX_EVENT_TYPES } from './jobs/institutional-outbox-dispatcher.js';
import { PlatformProbeOutboxWorker } from './jobs/platform-probe-outbox-worker.js';
import { listRegisteredEventTypes, registerBossWorkers } from './jobs/handlers.js';

export interface WorkerOptions {
  port?: number;
  batchSize?: number;
  pollIntervalMs?: number;
  maxRetries?: number;
  bossClient?: any;
  pool?: pg.Pool;
}

export interface WorkerRuntime {
  pool: pg.Pool;
  boss: any;
  outboxWorker: { start(): void; stop(): void; processBatch(): Promise<number> };
  server: http.Server | null;
  port: number;
  status: () => Promise<{
    status: string;
    service: string;
    outbox: string;
    boss: string;
    db: string;
    registeredQueues: string[];
  }>;
  stop: () => Promise<void>;
}

let activeRuntime: WorkerRuntime | null = null;

/**
 * Arranca el servicio Worker y sus consumidores asíncronos.
 */
export async function startWorker(options: WorkerOptions = {}): Promise<WorkerRuntime> {
  const pool = options.pool || getDbPool();
  const boss = options.bossClient || getBoss();

  // 1. Iniciar pg-boss si cuenta con método start() y no está iniciado
  if (typeof boss.on === 'function') {
    boss.on('error', (err: any) => {
      console.warn('[Plataforma Worker] Evento de error en PgBoss:', err.message);
    });
  }

  if (typeof boss.start === 'function') {
    await boss.start();
  }

  // 2. Registrar consumidores en boss para cada cola registrada
  const tenantId=process.env.OUTBOX_TENANT_ID||undefined;
  const eventTypes=(process.env.OUTBOX_EVENT_TYPES||'').split(',').map(value=>value.trim()).filter(Boolean);
  const platformProbeMode=process.env.PLATFORM_PROBE_WORKER==='true';
  if(platformProbeMode&&(tenantId||eventTypes.length!==1||eventTypes[0]!=='platform_ai_connection_probe'))
    throw new Error('El worker global solo admite platform_ai_connection_probe y no admite tenant fijo.');
  if(!platformProbeMode&&tenantId)throw new Error('OUTBOX_TENANT_ID quedó deprecado; el worker institucional descubre todos los tenants activos.');
  const institutionalEvents=eventTypes.length?eventTypes:INSTITUTIONAL_OUTBOX_EVENT_TYPES.filter(type=>
    type!=='knowledge_embedding'||process.env.KNOWLEDGE_HYBRID_ENABLED==='true');
  if(!platformProbeMode&&institutionalEvents.some(type=>!INSTITUTIONAL_OUTBOX_EVENT_TYPES.includes(type as any)))
    throw new Error('OUTBOX_EVENT_TYPES incluye tipos no autorizados para el worker institucional.');
  const queuePrefix=process.env.OUTBOX_QUEUE_PREFIX||'';
  const selectedEvents=platformProbeMode?eventTypes:institutionalEvents;
  if (typeof boss.work === 'function') {
    await registerBossWorkers(boss,{eventTypes:selectedEvents,queuePrefix,
      localConcurrency:Number(process.env.WORKER_LOCAL_CONCURRENCY||2)});
  }

  // 3. Discover active institutions, then delegate events through tenant RLS.
  const outboxWorker = platformProbeMode
    ? new PlatformProbeOutboxWorker(pool,boss,{controlSchema:process.env.PLATFORM_CONTROL_SCHEMA,queuePrefix,
      pollIntervalMs:options.pollIntervalMs??2000,batchSize:options.batchSize??20})
    : new InstitutionalOutboxDispatcher(pool,boss,{controlSchema:process.env.PLATFORM_CONTROL_SCHEMA,queuePrefix,
      pollIntervalMs:options.pollIntervalMs??2000,batchSizePerTenant:options.batchSize??10,
      eventTypes:institutionalEvents});
  outboxWorker.start();

  // 4. Servidor HTTP de Liveness / Readiness observable
  const app = express();
  app.get('/healthz', (_req, res) => {
    res.status(200).send('OK');
  });

  const getStatus = async () => {
    let dbStatus = 'DISCONNECTED';
    let isReady = true;

    try {
      await pool.query('SELECT 1;');
      dbStatus = 'CONNECTED';
    } catch {
      dbStatus = 'DISCONNECTED';
      isReady = false;
    }

    return {
      status: isReady ? 'READY' : 'NOT_READY',
      service: 'Plataforma Pedagógica Adaptativa Worker',
      outbox: 'RUNNING',
      boss: 'CONNECTED',
      db: dbStatus,
      registeredQueues: listRegisteredEventTypes()
    };
  };

  app.get('/readyz', async (_req, res) => {
    const statusObj = await getStatus();
    if (statusObj.status === 'READY') {
      res.status(200).json(statusObj);
    } else {
      res.status(503).json(statusObj);
    }
  });

  let server: http.Server | null = null;
  const port = options.port ?? (process.env.WORKER_PORT ? parseInt(process.env.WORKER_PORT, 10) : 0);

  if (port !== undefined && port >= 0) {
    server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server!.listen(port, '127.0.0.1', () => resolve());
    });
  }

  const runtime: WorkerRuntime = {
    pool,
    boss,
    outboxWorker,
    server,
    port: server ? (server.address() as any).port : port,
    status: getStatus,
    stop: async () => {
      outboxWorker.stop();
      if (typeof boss.stop === 'function') {
        try {
          await boss.stop();
        } catch {}
      }
      if (server) {
        const closing = new Promise<void>((resolve) => server!.close(() => resolve()));
        // Readiness probes use keep-alive HTTP clients. Close idle sockets as
        // part of shutdown so they cannot keep a stopped worker's listener alive.
        server.closeIdleConnections?.();
        server.closeAllConnections?.();
        await closing;
      }
      activeRuntime = null;
    }
  };

  activeRuntime = runtime;
  return runtime;
}

/**
 * Detiene el runtime activo del worker de manera controlada.
 */
export async function stopWorker(runtime?: WorkerRuntime): Promise<void> {
  const target = runtime || activeRuntime;
  if (target) {
    await target.stop();
  }
}

// Punto de entrada CLI si se ejecuta directamente
const isMain = process.argv[1] && (process.argv[1].endsWith('worker.js') || process.argv[1].endsWith('worker.ts'));

if (isMain && process.env.NODE_ENV !== 'test') {
  const defaultPort = process.env.WORKER_PORT ? parseInt(process.env.WORKER_PORT, 10) : 4001;

  startWorker({ port: defaultPort })
    .then((runtime) => {
      console.log(`[Plataforma Worker] Worker iniciado en puerto observable ${runtime.port}`);
    })
    .catch((err) => {
      console.error('[Plataforma Worker] Error fatal iniciando worker:', err);
      process.exit(1);
    });

  const gracefulShutdown = async (signal: string) => {
    console.log(`[Plataforma Worker] Recibida señal ${signal}, cerrando worker y drenando recursos...`);
    await stopWorker();
    await stopBoss();
    await closeDbPool();
    process.exit(0);
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));
}
