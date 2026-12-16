import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import path from 'path';
import fs from 'fs';
import { config } from './config.js';
import { getDbPool, closeDbPool, assertConfiguredAppRuntimeRole } from './db/pool.js';
import { correlationMiddleware, problemErrorHandler, sendProblem } from './http/problem.js';
import { aiRateLimiter } from './http/rate-limit.js';
import { authRouter } from './routes/auth.routes.js';
import { pilotAccessRouter } from './routes/pilot-access.routes.js';
import { authoringRouter } from './routes/authoring.routes.js';
import { tutorRouter } from './routes/tutor.routes.js';
import { evaluatorRouter } from './routes/evaluator.routes.js';
import { insightRouter } from './routes/insight.routes.js';
import { integrationsRouter } from './routes/integrations.routes.js';
import { aiRouter } from './routes/ai.routes.js';
import { academicRouter } from './routes/academic.routes.js';
import { studentRouter } from './routes/student-workshops.routes.js';
import { notificationsRouter } from './routes/notifications.routes.js';
import { analyticsRouter } from './routes/analytics.routes.js';
import { filesRouter } from './routes/files.routes.js';
import { knowledgeRouter } from './routes/knowledge.routes.js';
import { settingsRouter } from './routes/settings.routes.js';
import { ltiRouter } from './routes/lti.routes.js';
import { lifecycleRouter } from './routes/data-lifecycle.routes.js';
import { remediationRouter } from './routes/remediation.routes.js';
import { httpLogger, internalMetricsRouter } from './observability/index.js';
import { fingerprintLoadedModule, RUNTIME_ATTESTATION_MODULE } from './runtime-attestation.js';
import { AUTHORING_GENERATION_RUNTIME_FINGERPRINT } from './application/authoring/generation.service.js';
import { PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT } from './application/authoring/pedagogical-quality.service.js';
import { createPlatformProxy, validateLocalPlatformProxyTarget } from './http/platform-proxy.js';

const API_RUNTIME_ATTESTATION = Object.freeze({
  role: 'api',
  processId: process.pid,
  processStartedAt: new Date(Date.now() - process.uptime() * 1000).toISOString(),
  modules: [fingerprintLoadedModule(import.meta.url), RUNTIME_ATTESTATION_MODULE,
    AUTHORING_GENERATION_RUNTIME_FINGERPRINT, PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT]
});

export const app = express();

// La consola global se publica bajo el mismo origen que la app local, pero
// conserva su API, credenciales y pool de base de datos en un proceso aparte.
const platformProxyTarget = process.env.PLATFORM_API_PROXY_TARGET?.trim();
if (platformProxyTarget) {
  validateLocalPlatformProxyTarget(platformProxyTarget);
}
const platformProxy = platformProxyTarget ? createPlatformProxy(platformProxyTarget) : null;

// 1. Correlación de petición (x-request-id / x-correlation-id)
app.use(correlationMiddleware);
app.use(httpLogger);

// 2. Helmet con CSP estricto
app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        frameSrc: ["'none'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        imgSrc: ["'self'", 'data:'],
        styleSrc: ["'self'", "'unsafe-inline'"],
        scriptSrc: ["'self'", "'unsafe-inline'"]
      }
    },
    crossOriginEmbedderPolicy: false
  })
);

// 3. CORS estricto basado en lista blanca
const allowedOrigins = config.ALLOWED_ORIGINS.split(',').map((o) => o.trim());
app.use(
  cors({
    origin: (origin, callback) => {
      // Permitir peticiones sin origen (ej. curl, postman, server-to-server) o en lista blanca
      if (!origin || allowedOrigins.includes(origin)) {
        callback(null, true);
      } else {
        callback(null, false);
      }
    },
    credentials: true
  })
);

// 4. Solo las escrituras del borrador completo leen el JSON después de autorizar
// al docente. La revisión, la generación y la publicación mantienen el límite común.
const parseJson = express.json({ limit: '100kb' });
app.use((req, res, next) => {
  if ((req.method === 'POST' && /^\/api\/(?:v1\/)?authoring\/drafts\/?$/i.test(req.path)) ||
      (req.method === 'PUT' && /^\/api\/(?:v1\/)?authoring\/drafts\/[^/]+\/?$/i.test(req.path))) {
    return next();
  }
  return parseJson(req, res, next);
});

// 5. Parseo seguro de cookies
app.use((req, _res, next) => {
  if (!req.cookies && req.headers.cookie) {
    req.cookies = {};
    const parts = req.headers.cookie.split(';').map((c) => c.trim());
    for (const part of parts) {
      const eqIdx = part.indexOf('=');
      if (eqIdx > 0) {
        const key = part.substring(0, eqIdx).trim();
        const val = part.substring(eqIdx + 1).trim();
        try {
          req.cookies[key] = decodeURIComponent(val);
        } catch {
          req.cookies[key] = val;
        }
      }
    }
  } else if (!req.cookies) {
    req.cookies = {};
  }
  next();
});

// Endpoints de Liveness y Readiness
app.get('/healthz', (_req, res) => {
  res.status(200).send('OK');
});

app.get('/readyz', async (_req, res) => {
  try {
    const pool = getDbPool();
    await pool.query('SELECT 1;');
    await assertConfiguredAppRuntimeRole(pool);
    res.status(200).json({
      status: 'READY',
      service: 'Plataforma Pedagógica Adaptativa API',
      db: 'CONNECTED',
      ...(config.AUTH_MODE === 'local' ? { runtime: API_RUNTIME_ATTESTATION } : {})
    });
  } catch (err: any) {
    res.status(503).json({
      status: 'NOT_READY',
      service: 'Plataforma Pedagógica Adaptativa API',
      db: 'DISCONNECTED',
      error: err.message
    });
  }
});

// Endpoint de salud general
app.get('/api/health', async (_req, res) => {
  let dbOk = false;
  try {
    const pool = getDbPool();
    await pool.query('SELECT 1;');
    dbOk = true;
  } catch {
    dbOk = false;
  }

  if (!dbOk) {
    res.status(503).json({
      status: 'NOT_READY',
      ready: false,
      db: 'DISCONNECTED',
      version: '1.0.0',
      service: 'Plataforma Pedagógica Adaptativa API',
      timestamp: new Date().toISOString()
    });
    return;
  }

  res.json({
    status: 'UP',
    ready: true,
    db: 'CONNECTED',
    version: '1.0.0',
    service: 'Plataforma Pedagógica Adaptativa API',
    timestamp: new Date().toISOString()
  });
});

// Interruptor de seguridad de endpoints demo y simuladores en producción
const DEMO_PROTECTED_ROUTES = [
  '/api/v1/auth/demo-login',
  '/api/auth/demo-login',
  '/api/v1/auth/login',
  '/api/auth/login',
  '/api/v1/authoring/simulate',
  '/api/authoring/simulate'
];

app.use((req, res, next) => {
  const isProd = process.env.NODE_ENV === 'production' || config.NODE_ENV === 'production';
  const demoEnabled = process.env.ENABLE_DEMO_ENDPOINTS === 'true' || config.ENABLE_DEMO_ENDPOINTS === 'true';
  if (isProd && !demoEnabled) {
    const isProtected =
      DEMO_PROTECTED_ROUTES.includes(req.path) ||
      req.path.startsWith('/api/v1/demo') ||
      req.path.startsWith('/api/demo');
    if (isProtected) {
      sendProblem(
        res,
        503,
        'DEMO_ENDPOINT_DISABLED',
        'Endpoints de demostración y simulación deshabilitados en entorno de producción.'
      );
      return;
    }
  }
  next();
});

if (['local', 'demo'].includes(config.AUTH_MODE)) {
  app.use('/api/v1/platform', (req, res, next) => {
    if (!platformProxyTarget) {
      return sendProblem(res, 503, 'PLATFORM_CONTROL_NOT_CONFIGURED',
        'Configura la base global y el secreto independiente de plataforma para habilitar este acceso.');
    }
    return platformProxy!(req, res, next);
  });
}

// Enrutador canónico v1
const v1Router = express.Router();
v1Router.use('/auth', pilotAccessRouter);
v1Router.use('/auth', authRouter);
v1Router.use('/authoring', authoringRouter);
v1Router.use('/tutor', tutorRouter);
v1Router.use('/evaluator', evaluatorRouter);
v1Router.use('/insight', insightRouter);
v1Router.use('/integrations', integrationsRouter);
v1Router.use('/ai', aiRateLimiter, aiRouter);
v1Router.use('/academic', academicRouter);
v1Router.use('/student', studentRouter);
v1Router.use('/notifications', notificationsRouter);
v1Router.use('/analytics', analyticsRouter);
v1Router.use('/files', filesRouter);
v1Router.use('/knowledge', knowledgeRouter);
v1Router.use('/settings', settingsRouter);
v1Router.use('/lti', ltiRouter);
v1Router.use('/lifecycle', lifecycleRouter);
v1Router.use('/remediation', remediationRouter);
v1Router.use('/internal', internalMetricsRouter);

// Endpoint directo /internal/metrics conforme a T067
app.use('/internal', internalMetricsRouter);

// Prefijo canónico /api/v1
app.use('/api/v1', v1Router);

// Alias temporal /api con cabecera Deprecation conforme a ADR
const deprecationMiddleware = (req: any, res: any, next: any) => {
  res.set('Deprecation', '@deprecated Use /api/v1 instead');
  res.set('Link', `</api/v1${req.path}>; rel="successor-version"`);
  next();
};
app.use('/api', deprecationMiddleware, v1Router);

// 404 estructurado para rutas bajo /api o /api/v1
app.use(['/api/v1/*', '/api/*'], (req, res) => {
  sendProblem(res, 404, 'NOT_FOUND', `La ruta ${req.originalUrl} no fue encontrada en esta API.`);
});

// Servir Frontend estático unificado (dist o mockup)
const publicDir = fs.existsSync(path.resolve(process.cwd(), 'dist'))
  ? path.resolve(process.cwd(), 'dist')
  : path.resolve(process.cwd(), 'mockup');
// La SPA local comparte origen con la API. Publica el tenant desde el proceso
// local para que los modos demo/local no dependan de un config.json estático.
app.get('/config.json', (_req, res, next) => {
  if (!['local', 'demo'].includes(config.AUTH_MODE)) return next();
  const tenantId = process.env.DEFAULT_TENANT_ID?.trim();
  if (!tenantId) {
    return sendProblem(res, 503, 'TENANT_CONFIG_MISSING', 'Falta DEFAULT_TENANT_ID para el modo de autenticación local.');
  }
  res.setHeader('Cache-Control', 'no-store');
  const aiInteractiveMs = Math.max(45000, Number(process.env.AI_INTERACTIVE_HTTP_TIMEOUT_MS) || 120000);
  return res.json({ authMode: config.AUTH_MODE, tenantId,
    timeoutProfiles: { aiInteractiveMs, aiMinimumMs: 45000 } });
});
app.get('/js/data/seed.js', (_req, res) => {
  res.set('Cache-Control', 'no-store').status(404).type('text/plain').send('Not Found');
});
app.use(express.static(publicDir));

// Fallback SPA
app.get('*', (req, res, next) => {
  if (req.path.startsWith('/api') || req.path.startsWith('/internal') || req.path.startsWith('/healthz') || req.path.startsWith('/readyz')) {
    return next();
  }
  const indexPath = path.join(publicDir, 'index.html');
  if (fs.existsSync(indexPath)) {
    res.sendFile(indexPath);
  } else {
    res.status(404).send('Not Found');
  }
});

// Manejador centralizado de errores application/problem+json
app.use(problemErrorHandler);

let server: any = null;

const isMain = process.argv[1] && (process.argv[1].endsWith('server.js') || process.argv[1].endsWith('server.ts'));

if (isMain && process.env.NODE_ENV !== 'test') {
  server = app.listen(config.PORT, config.HOST, () => {
    console.log(`[Plataforma API] Servidor activo en http://${config.HOST}:${config.PORT} (Modo: ${config.NODE_ENV})`);
  });

  const shutdown = async () => {
    console.log('[Plataforma API] Recibida señal de apagado, cerrando conexiones...');
    if (server) {
      server.close();
    }
    await closeDbPool();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}
