import { z } from 'zod';
import { DEVELOPMENT_APP_KEK, resolveTenantAiKeyring, resolveTenantAiWriteFormat, type TenantAiKeyring, type TenantAiWriteFormat } from './config/app-kek.js';

export const KNOWN_DEFAULT_SECRETS = {
  JWT_SECRET: 'jwt_secret_dev_32_characters_long_min',
  SESSION_SECRET: 'session_secret_dev_32_characters_long_min',
  APP_KEK_64: DEVELOPMENT_APP_KEK,
  APP_KEK_32: '0123456789abcdef0123456789abcdef'
};

export const ApiConfigSchema = z.object({
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('127.0.0.1'),
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL es requerida'),
  APP_DATABASE_URL: z.string().min(1).optional(),
  PG_BOSS_DATABASE_URL: z.string().min(1).optional(),
  PG_BOSS_SCHEMA: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/).default('pgboss'),
  PG_BOSS_CREATE_SCHEMA: z.enum(['true', 'false']).transform(value => value === 'true').default('false'),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(40).default(12),
  STUDENT_INTERACTION_POOL_MAX: z.coerce.number().int().min(1).max(10).default(2),
  PG_BOSS_POOL_MAX: z.coerce.number().int().min(1).max(10).default(2),
  AI_INTERACTIVE_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(8),
  AI_INTERACTIVE_MAX_QUEUE: z.coerce.number().int().min(1).max(200).default(40),
  AI_INTERACTIVE_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(5_000).max(180_000).default(90_000),
  AUTH_MODE: z.enum(['demo', 'oidc', 'local']).default('oidc'),
  JWT_SECRET: z.string().min(16).default(KNOWN_DEFAULT_SECRETS.JWT_SECRET),
  JWT_EXPIRES_IN: z.string().default('8h'),
  SESSION_SECRET: z.string().min(16).default(KNOWN_DEFAULT_SECRETS.SESSION_SECRET),
  APP_KEK: z.string().min(32).default(KNOWN_DEFAULT_SECRETS.APP_KEK_64),
  ALLOWED_ORIGINS: z.string().default('http://127.0.0.1:3000,http://localhost:3000'),
  AI_MODE: z.enum(['live', 'simulated']).default('live'),
  ENABLE_DEMO_ENDPOINTS: z.string().default('false'),
  JWT_KEYRING: z.string().optional(),
  TENANT_AI_KEYRING_JSON: z.string().optional(),
  TENANT_AI_ACTIVE_KEY_ID: z.string().optional(),
  TENANT_AI_WRITE_FORMAT: z.enum(['v1', 'aiv2']).default('v1')
});

type ParsedApiConfig = z.infer<typeof ApiConfigSchema>;
export type ApiConfig = Omit<ParsedApiConfig, 'TENANT_AI_KEYRING_JSON' | 'TENANT_AI_ACTIVE_KEY_ID' | 'TENANT_AI_WRITE_FORMAT'> & {
  tenantAiKeyring?: TenantAiKeyring;
  tenantAiWriteFormat: TenantAiWriteFormat;
};

function databaseRoleName(connectionString: string | undefined): string | null {
  if (!connectionString) return null;
  try { return decodeURIComponent(new URL(connectionString).username); } catch { return null; }
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  const isProduction = env.NODE_ENV === 'production';

  // En producción, verificaciones de seguridad estrictas
  if (isProduction) {
    if (!env.APP_DATABASE_URL) {
      throw new Error('Configuración inválida en producción: APP_DATABASE_URL es obligatoria para el runtime institucional.');
    }
    if (!env.PG_BOSS_DATABASE_URL) {
      throw new Error('Configuración inválida en producción: PG_BOSS_DATABASE_URL es obligatoria para el broker.');
    }
    if (databaseRoleName(env.APP_DATABASE_URL) === databaseRoleName(env.PG_BOSS_DATABASE_URL)) {
      throw new Error('Configuración inválida en producción: APP_DATABASE_URL y PG_BOSS_DATABASE_URL deben usar roles distintos.');
    }
    if (env.PG_BOSS_CREATE_SCHEMA === 'true') {
      throw new Error('Configuración inválida en producción: el broker no puede crear esquemas; PG_BOSS_SCHEMA debe preaprovisionarse con su rol propietario.');
    }

    const authMode = env.AUTH_MODE;
    if (authMode === 'demo' || !authMode) {
      throw new Error("Configuración inválida en producción: AUTH_MODE 'demo' no está permitido en producción.");
    }

    const aiMode = env.AI_MODE;
    if (aiMode === 'simulated') {
      throw new Error("Configuración inválida en producción: AI_MODE 'simulated' no está permitido en producción.");
    }

    if (env.ENABLE_DEMO_ENDPOINTS === 'true') {
      throw new Error('Configuración inválida en producción: ENABLE_DEMO_ENDPOINTS no puede ser "true" en producción.');
    }

    if (!env.JWT_SECRET || env.JWT_SECRET === KNOWN_DEFAULT_SECRETS.JWT_SECRET) {
      throw new Error('Configuración inválida en producción: JWT_SECRET debe ser configurado con un secreto seguro no predeterminado.');
    }

    if (!env.SESSION_SECRET || env.SESSION_SECRET === KNOWN_DEFAULT_SECRETS.SESSION_SECRET) {
      throw new Error('Configuración inválida en producción: SESSION_SECRET debe ser configurado con un secreto seguro no predeterminado.');
    }

    if (
      !env.APP_KEK ||
      env.APP_KEK === KNOWN_DEFAULT_SECRETS.APP_KEK_64 ||
      env.APP_KEK === KNOWN_DEFAULT_SECRETS.APP_KEK_32
    ) {
      throw new Error('Configuración inválida en producción: APP_KEK debe ser configurada con una clave segura no predeterminada.');
    }
  }

  const raw = {
    PORT: env.PORT,
    HOST: env.HOST,
    NODE_ENV: env.NODE_ENV,
    // Test fixtures can change DATABASE_URL to a per-test schema after the
    // process starts. Production/development keep APP_DATABASE_URL precedence.
    DATABASE_URL: (env.NODE_ENV === 'test'
      ? env.DATABASE_URL || env.APP_DATABASE_URL
      : env.APP_DATABASE_URL || env.DATABASE_URL) || '',
    APP_DATABASE_URL: env.APP_DATABASE_URL,
    PG_BOSS_DATABASE_URL: env.PG_BOSS_DATABASE_URL,
    PG_BOSS_SCHEMA: env.PG_BOSS_SCHEMA,
    PG_BOSS_CREATE_SCHEMA: env.PG_BOSS_CREATE_SCHEMA ?? (env.PG_BOSS_DATABASE_URL ? 'false' : 'true'),
    DB_POOL_MAX: env.DB_POOL_MAX,
    STUDENT_INTERACTION_POOL_MAX: env.STUDENT_INTERACTION_POOL_MAX,
    PG_BOSS_POOL_MAX: env.PG_BOSS_POOL_MAX,
    AI_INTERACTIVE_MAX_CONCURRENCY: env.AI_INTERACTIVE_MAX_CONCURRENCY,
    AI_INTERACTIVE_MAX_QUEUE: env.AI_INTERACTIVE_MAX_QUEUE,
    AI_INTERACTIVE_QUEUE_TIMEOUT_MS: env.AI_INTERACTIVE_QUEUE_TIMEOUT_MS,
    AUTH_MODE: env.AUTH_MODE,
    JWT_SECRET: env.JWT_SECRET,
    JWT_EXPIRES_IN: env.JWT_EXPIRES_IN,
    SESSION_SECRET: env.SESSION_SECRET,
    APP_KEK: env.APP_KEK,
    ALLOWED_ORIGINS: env.ALLOWED_ORIGINS,
    AI_MODE: env.AI_MODE,
    ENABLE_DEMO_ENDPOINTS: env.ENABLE_DEMO_ENDPOINTS,
    JWT_KEYRING: env.JWT_KEYRING,
    TENANT_AI_KEYRING_JSON: env.TENANT_AI_KEYRING_JSON,
    TENANT_AI_ACTIVE_KEY_ID: env.TENANT_AI_ACTIVE_KEY_ID,
    TENANT_AI_WRITE_FORMAT: env.TENANT_AI_WRITE_FORMAT
  };

  const parsed = ApiConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const errorDetails = parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join(', ');
    throw new Error(`Error en validación de configuración: ${errorDetails}`);
  }

  const { TENANT_AI_KEYRING_JSON, TENANT_AI_ACTIVE_KEY_ID, TENANT_AI_WRITE_FORMAT, ...safeConfig } = parsed.data;
  const tenantAiKeyring = resolveTenantAiKeyring(TENANT_AI_KEYRING_JSON, TENANT_AI_ACTIVE_KEY_ID);
  const tenantAiWriteFormat = resolveTenantAiWriteFormat(TENANT_AI_WRITE_FORMAT, tenantAiKeyring);
  return { ...safeConfig, tenantAiKeyring, tenantAiWriteFormat };
}

/**
 * Sanitiza la configuración removiendo y enmascarando cualquier secreto para observabilidad y logs.
 */
export function sanitizeConfig(cfg: ApiConfig): Record<string, unknown> {
  return {
    PORT: cfg.PORT,
    HOST: cfg.HOST,
    NODE_ENV: cfg.NODE_ENV,
    DATABASE_URL: cfg.DATABASE_URL ? cfg.DATABASE_URL.replace(/:([^:@]+)@/, ':***REDACTED***@') : undefined,
    APP_DATABASE_URL: cfg.APP_DATABASE_URL ? cfg.APP_DATABASE_URL.replace(/:([^:@]+)@/, ':***REDACTED***@') : undefined,
    PG_BOSS_DATABASE_URL: cfg.PG_BOSS_DATABASE_URL ? cfg.PG_BOSS_DATABASE_URL.replace(/:([^:@]+)@/, ':***REDACTED***@') : undefined,
    PG_BOSS_SCHEMA: cfg.PG_BOSS_SCHEMA,
    PG_BOSS_CREATE_SCHEMA: cfg.PG_BOSS_CREATE_SCHEMA,
    DB_POOL_MAX: cfg.DB_POOL_MAX,
    STUDENT_INTERACTION_POOL_MAX: cfg.STUDENT_INTERACTION_POOL_MAX,
    PG_BOSS_POOL_MAX: cfg.PG_BOSS_POOL_MAX,
    AI_INTERACTIVE_MAX_CONCURRENCY: cfg.AI_INTERACTIVE_MAX_CONCURRENCY,
    AI_INTERACTIVE_MAX_QUEUE: cfg.AI_INTERACTIVE_MAX_QUEUE,
    AI_INTERACTIVE_QUEUE_TIMEOUT_MS: cfg.AI_INTERACTIVE_QUEUE_TIMEOUT_MS,
    AUTH_MODE: cfg.AUTH_MODE,
    JWT_SECRET: '***REDACTED***',
    JWT_EXPIRES_IN: cfg.JWT_EXPIRES_IN,
    SESSION_SECRET: '***REDACTED***',
    APP_KEK: '***REDACTED***',
    ALLOWED_ORIGINS: cfg.ALLOWED_ORIGINS,
    AI_MODE: cfg.AI_MODE,
    ENABLE_DEMO_ENDPOINTS: cfg.ENABLE_DEMO_ENDPOINTS,
    JWT_KEYRING: cfg.JWT_KEYRING ? '***REDACTED***' : undefined,
    TENANT_AI_WRITE_FORMAT: cfg.tenantAiWriteFormat,
    TENANT_AI_KEYRING_CONFIGURED: Boolean(cfg.tenantAiKeyring)
  };
}

export const config = loadConfig();
