import express, { type Request, type Response, type NextFunction } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import type pg from 'pg';
import type { PlatformConfig } from './config/platform-config.js';
import { mountPlatformRoutes } from './routes/platform-route-registry.js';

export function createPlatformApp(pool: pg.Pool, config: PlatformConfig) {
  const app = express();
  app.disable('x-powered-by');
  app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
  app.use(cors({
    origin: (origin, callback) => callback(null, !origin || config.allowedOrigins.includes(origin)),
    credentials: true,
    allowedHeaders: ['Content-Type', 'X-Platform-CSRF', 'X-Request-Id'],
    methods: ['GET', 'POST', 'PATCH', 'PUT', 'OPTIONS']
  }));
  app.use(express.json({ limit: '16kb', strict: true }));
  app.use((req: Request, _res: Response, next: NextFunction) => {
    req.cookies = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const index = part.indexOf('=');
      if (index <= 0) continue;
      const key = part.slice(0, index).trim();
      const value = part.slice(index + 1).trim();
      try { req.cookies[key] = decodeURIComponent(value); } catch { req.cookies[key] = value; }
    }
    next();
  });
  app.get('/healthz', (_req, res) => res.status(200).send('OK'));
  app.get('/readyz', async (_req, res) => {
    try { await pool.query('SELECT 1'); return res.json({ status: 'READY', service: 'Daniela Platform Control' }); }
    catch { return res.status(503).json({ status: 'NOT_READY', service: 'Daniela Platform Control' }); }
  });
  mountPlatformRoutes(app, pool, config);
  app.use('/api', (_req, res) => res.status(404).type('application/problem+json').json({ status: 404, title: 'NOT_FOUND' }));
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (res.headersSent) return;
    res.status(500).type('application/problem+json').json({ status: 500, title: 'INTERNAL_ERROR', detail: 'No fue posible completar la solicitud.' });
  });
  return app;
}
