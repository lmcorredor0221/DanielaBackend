import type { Express } from 'express';
import type pg from 'pg';
import type { PlatformConfig } from '../config/platform-config.js';
import { createPlatformAuthRouter } from './platform-auth.routes.js';
import { createPlatformTenantRouter } from './platform-tenant.routes.js';
import { createPlatformTenantAiRouter } from './platform-tenant-ai.routes.js';
import { createPlatformTenantAuthRouter } from './platform-tenant-auth.routes.js';
import { createPlatformLicenseRouter } from './platform-licenses.routes.js';
import { createPlatformAnalyticsRouter } from './platform-analytics.routes.js';
import { createPlatformOperationsRouter } from './platform-operations.routes.js';

export function mountPlatformRoutes(app: Express, pool: pg.Pool, config: PlatformConfig): void {
  app.use('/api/v1/platform/auth', createPlatformAuthRouter(pool, config));
  app.use('/api/v1/platform', createPlatformTenantRouter(pool, config));
  app.use('/api/v1/platform', createPlatformTenantAiRouter(pool, config));
  app.use('/api/v1/platform', createPlatformTenantAuthRouter(pool, config));
  app.use('/api/v1/platform', createPlatformLicenseRouter(pool, config));
  app.use('/api/v1/platform', createPlatformAnalyticsRouter(pool, config));
  app.use('/api/v1/platform', createPlatformOperationsRouter(pool, config));
}
