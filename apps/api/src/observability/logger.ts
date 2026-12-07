import pino, { type Logger, type LoggerOptions } from 'pino';
import { pinoHttp, stdSerializers, type HttpLogger } from 'pino-http';
import crypto from 'node:crypto';

export const REDACT_PATHS = [
  'authorization',
  '*.authorization',
  '*.*.authorization',
  'cookie',
  '*.cookie',
  '*.*.cookie',
  'set-cookie',
  '*.set-cookie',
  '*.*.set-cookie',
  'apiKey',
  '*.apiKey',
  '*.*.apiKey',
  'deepseekApiKey',
  '*.deepseekApiKey',
  '*.*.deepseekApiKey',
  'openaiApiKey',
  '*.openaiApiKey',
  '*.*.openaiApiKey',
  'geminiApiKey',
  '*.geminiApiKey',
  '*.*.geminiApiKey',
  'password',
  '*.password',
  '*.*.password',
  'secret',
  '*.secret',
  '*.*.secret',
  'token',
  '*.token',
  '*.*.token',
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.headers["x-auth-token"]',
  'x-platform-csrf',
  '*.x-platform-csrf',
  '*.*.x-platform-csrf',
  'req.headers.x-platform-csrf',
  'req.headers["x-platform-csrf"]',
  'verificationCode', '*.verificationCode', '*.*.verificationCode',
  'proofTicket', '*.proofTicket', '*.*.proofTicket',
  'accessGrant', '*.accessGrant', '*.*.accessGrant',
  'magicLink', '*.magicLink', '*.*.magicLink',
  'browserNonce', '*.browserNonce', '*.*.browserNonce',
  'req.headers["x-auth-flow"]', 'req.headers["x-auth-nonce"]',
  'req.headers["x-auth-proof"]', 'req.headers["x-proof-ticket"]',
  'req.headers.x-auth-flow', 'req.headers.x-auth-nonce',
  'req.headers.x-auth-proof', 'req.headers.x-proof-ticket',
  'email', '*.email', '*.*.email',
  'verification_code', '*.verification_code', '*.*.verification_code',
  'proof_ticket', '*.proof_ticket', '*.*.proof_ticket',
  'access_grant', '*.access_grant', '*.*.access_grant'
];

const SENSITIVE_QUERY_KEYS = new Set([
  'authorization', 'apikey', 'accesstoken', 'refreshtoken', 'token', 'code', 'otp',
  'verificationcode', 'proofticket', 'accessgrant', 'magiclink', 'nonce', 'password',
  'secret', 'ticket', 'email', 'flowid', 'contextid'
]);

/** Keep useful route diagnostics while preventing auth material in query strings from reaching logs. */
export function redactRequestUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl) return '[REDACTED_URL]';
  try {
    const parsed = new URL(rawUrl, 'http://localhost');
    const normalizedPath = parsed.pathname.replace(/(\/(?:magic-link|verify-link|redeem)\/)[^/?#]+/ig, '$1[REDACTED]');
    for (const key of new Set([...parsed.searchParams.keys()])) {
      const normalizedKey = key.replace(/[-_]/g, '').toLowerCase();
      if (SENSITIVE_QUERY_KEYS.has(normalizedKey)) parsed.searchParams.set(key, '[REDACTED]');
    }
    const safeQuery = parsed.searchParams.toString();
    return `${normalizedPath}${safeQuery ? `?${safeQuery}` : ''}`;
  } catch {
    const queryAt = rawUrl.indexOf('?');
    return queryAt < 0 ? rawUrl : `${rawUrl.slice(0, queryAt)}?[REDACTED]`;
  }
}

export const defaultLoggerOptions: LoggerOptions = {
  level: process.env.LOG_LEVEL || (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
  redact: {
    paths: REDACT_PATHS,
    censor: '[REDACTED]'
  },
  timestamp: pino.stdTimeFunctions.isoTime
};

export const logger: Logger = pino(defaultLoggerOptions);

export function createLogger(component: string, options?: Partial<LoggerOptions>): Logger {
  return logger.child({ component, ...options });
}

export function createHttpLogger(customLogger: Logger = logger): HttpLogger {
  return pinoHttp({
    logger: customLogger,
    serializers: {
      req: (req: any) => {
        const serialized = stdSerializers.req(req);
        return { ...serialized, url: redactRequestUrl(serialized.url) };
      }
    },
    genReqId: (req: any) => {
      const incoming = req.headers['x-request-id'] || req.headers['x-correlation-id'];
      if (typeof incoming === 'string' && incoming.trim().length > 0) {
        return incoming.trim();
      }
      return crypto.randomUUID();
    },
    customAttributeKeys: {
      reqId: 'correlationId'
    },
    customProps: (req: any) => ({
      correlationId: req.id || req.correlationId || req.headers['x-correlation-id'],
      tenantId: req.principal?.tenantId || req.tenantId || req.headers['x-tenant-id']
    }),
    autoLogging: {
      ignore: (req: any) => {
        // Ignorar liveness / readiness de ruido de logs
        return req.url === '/healthz' || req.url === '/readyz';
      }
    }
  });
}

export const httpLogger: HttpLogger = createHttpLogger(logger);
