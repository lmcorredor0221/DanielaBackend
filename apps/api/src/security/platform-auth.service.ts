import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import { SignJWT, jwtVerify } from 'jose';
import type pg from 'pg';

const ISSUER = 'daniela-platform';
const AUDIENCE = 'daniela-platform-admin';
const ROLE = 'platform_admin';

export interface PlatformAuthOptions {
  schema: string;
  jwtSecret: string;
  accessTtlSeconds: number;
  sessionTtlMs: number;
  dummyPasswordHash?: string;
}

export interface PlatformPrincipal {
  id: string;
  username: string;
  displayName: string;
  role: typeof ROLE;
  status: 'ACTIVE' | 'INACTIVE' | 'LOCKED';
  credentialVersion: number;
}

export interface PlatformIssuedSession {
  accessToken: string;
  refreshToken: string;
  csrfToken: string;
  principal: PlatformPrincipal;
  expiresAt: number;
}

function schemaName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de control inválido.');
  return `"${value}"`;
}

export function hashPlatformRefreshToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function hashPlatformUsername(username: string): string {
  return crypto.createHash('sha256').update(username.trim().normalize('NFKC').toLocaleLowerCase('en-US')).digest('hex');
}

function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString('base64url');
}

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(16).toString('hex')}`;
}

function publicPrincipal(row: any): PlatformPrincipal {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: ROLE,
    status: row.status,
    credentialVersion: Number(row.credential_version)
  };
}

export class PlatformAuthService {
  private readonly schema: string;
  private readonly secret: Uint8Array;
  private dummyHash?: string;

  constructor(private readonly pool: pg.Pool, private readonly options: PlatformAuthOptions) {
    this.schema = schemaName(options.schema);
    this.secret = new TextEncoder().encode(options.jwtSecret);
  }

  private async dummyPassword(): Promise<string> {
    if (!this.dummyHash) this.dummyHash = this.options.dummyPasswordHash || await argon2.hash(randomToken(48));
    return this.dummyHash;
  }

  private async accessToken(principal: PlatformPrincipal, sessionId: string): Promise<string> {
    const now = Math.floor(Date.now() / 1000);
    return new SignJWT({ role: ROLE, sid: sessionId, cv: principal.credentialVersion, token_use: 'platform_access' })
      .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setSubject(principal.id)
      .setIssuedAt(now)
      .setExpirationTime(now + this.options.accessTtlSeconds)
      .sign(this.secret);
  }

  private async appendAudit(client: pg.PoolClient, input: {
    actorId?: string | null; usernameHash?: string | null; action: string; outcome: 'SUCCESS' | 'DENIED' | 'FAILED';
    reason?: string; correlationId?: string; metadata?: Record<string, unknown>;
  }): Promise<void> {
    await client.query(
      `INSERT INTO ${this.schema}.audit_events
       (id, actor_id, actor_username_hash, actor_source, action, entity, entity_id, outcome, reason, correlation_id, metadata, created_at)
       VALUES ($1,$2,$3,$4,$5,'platform_auth',$6,$7,$8,$9,$10,$11)`,
      [newId('paud'), input.actorId || null, input.usernameHash || null,
       input.actorId ? 'AUTHENTICATED_PRINCIPAL' : input.usernameHash ? 'ANONYMOUS_LOGIN' : 'LOCAL_OPERATOR_CLI', input.action,
       input.actorId || input.usernameHash || 'local_operator', input.outcome, input.reason || null,
       input.correlationId || newId('corr'), JSON.stringify(input.metadata || {}), Date.now()]
    );
  }

  async login(username: string, password: string, meta: { ip?: string; userAgent?: string; correlationId?: string }): Promise<PlatformIssuedSession | null> {
    const normalized = username.trim().normalize('NFKC');
    const client = await this.pool.connect();
    try {
      const found = await client.query(
        `SELECT p.id,p.username,p.display_name,p.status,p.credential_version,i.password_hash
         FROM ${this.schema}.principals p
         LEFT JOIN ${this.schema}.identities i ON i.principal_id=p.id AND i.provider_type='LOCAL'
         WHERE lower(p.username)=lower($1) LIMIT 1`, [normalized]
      );
      const row = found.rows[0];
      const hash = row?.password_hash || await this.dummyPassword();
      let passwordMatches = false;
      try { passwordMatches = await argon2.verify(hash, password); } catch { passwordMatches = false; }
      if (!row || !row.password_hash || row.status !== 'ACTIVE' || !passwordMatches) {
        await this.appendAudit(client, {
          actorId: row?.id || null,
          usernameHash: row?.id ? null : hashPlatformUsername(normalized),
          action: 'LOGIN_DENIED', outcome: 'DENIED', reason: 'INVALID_CREDENTIALS',
          correlationId: meta.correlationId, metadata: { authMethod: 'LOCAL_PASSWORD' }
        });
        return null;
      }

      const principal = publicPrincipal(row);
      const now = Date.now();
      const expiresAt = now + this.options.sessionTtlMs;
      const sessionId = newId('pses');
      const familyId = newId('pfam');
      const refreshToken = randomToken();
      const csrfToken = randomToken(24);
      await client.query('BEGIN');
      await client.query(`DELETE FROM ${this.schema}.login_rate_limits WHERE key=$1`, [`identity:${hashPlatformUsername(normalized)}`]);
      await client.query(
        `INSERT INTO ${this.schema}.sessions (id,principal_id,family_id,refresh_token_hash,expires_at,revoked,auth_time,credential_version,created_at)
         VALUES ($1,$2,$3,$4,$5,FALSE,$6,$7,$6)`,
        [sessionId, principal.id, familyId, hashPlatformRefreshToken(refreshToken), expiresAt, now, principal.credentialVersion]
      );
      await this.appendAudit(client, { actorId: principal.id, action: 'LOGIN_SUCCESS', outcome: 'SUCCESS', correlationId: meta.correlationId, metadata: { authMethod: 'LOCAL_PASSWORD' } });
      await client.query('COMMIT');
      return { accessToken: await this.accessToken(principal, sessionId), refreshToken, csrfToken, principal, expiresAt };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    } finally { client.release(); }
  }

  /** Conteo transaccional y compartido entre procesos; almacena solo hashes de identidad e IP. */
  async consumeLoginAttempt(username: string, ip: string | undefined): Promise<boolean> {
    const now = Date.now();
    const windowMs = 15 * 60_000;
    const identityKey = `identity:${hashPlatformUsername(username)}`;
    const ipHash = crypto.createHash('sha256').update(ip || 'unknown').digest('hex');
    const keys: Array<[string, number]> = [[identityKey, 5], [`ip:${ipHash}`, 20]];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      await client.query(`DELETE FROM ${this.schema}.login_rate_limits WHERE reset_at<=$1`, [now]);
      let blocked = false;
      for (const [key, limit] of keys) {
        const result = await client.query(
          `INSERT INTO ${this.schema}.login_rate_limits AS limits (key,hit_count,reset_at) VALUES ($1,1,$2)
           ON CONFLICT (key) DO UPDATE SET
             hit_count=LEAST(CASE WHEN limits.reset_at<=$3 THEN 1 ELSE limits.hit_count+1 END,$4),
             reset_at=CASE WHEN limits.reset_at<=$3 THEN $2 ELSE limits.reset_at END
           RETURNING hit_count`,
          [key, now + windowMs, now, limit + 1]
        );
        if (Number(result.rows[0].hit_count) > limit) blocked = true;
      }
      await client.query('COMMIT');
      return blocked;
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    } finally { client.release(); }
  }

  async authenticate(accessToken: string): Promise<PlatformPrincipal | null> {
    try {
      const verified = await jwtVerify(accessToken, this.secret, { issuer: ISSUER, audience: AUDIENCE, algorithms: ['HS256'] });
      const payload = verified.payload;
      if (payload.role !== ROLE || payload.token_use !== 'platform_access' || typeof payload.sid !== 'string' || typeof payload.sub !== 'string' || typeof payload.cv !== 'number') return null;
      const result = await this.pool.query(
        `SELECT p.id,p.username,p.display_name,p.status,p.credential_version
         FROM ${this.schema}.sessions s JOIN ${this.schema}.principals p ON p.id=s.principal_id
         WHERE s.id=$1 AND s.principal_id=$2 AND s.credential_version=$3 AND s.revoked=FALSE AND s.expires_at>$4
           AND p.status='ACTIVE' AND p.credential_version=$3 LIMIT 1`,
        [payload.sid, payload.sub, payload.cv, Date.now()]
      );
      return result.rows[0] ? publicPrincipal(result.rows[0]) : null;
    } catch { return null; }
  }

  async refresh(rawRefreshToken: string, correlationId?: string): Promise<PlatformIssuedSession | null> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const now = Date.now();
      const consumed = await client.query(
        `UPDATE ${this.schema}.sessions SET revoked=TRUE
         WHERE refresh_token_hash=$1 AND revoked=FALSE AND expires_at>$2 RETURNING *`,
        [hashPlatformRefreshToken(rawRefreshToken), now]
      );
      if (!consumed.rows[0]) {
        const prior = await client.query(`SELECT * FROM ${this.schema}.sessions WHERE refresh_token_hash=$1 LIMIT 1`, [hashPlatformRefreshToken(rawRefreshToken)]);
        if (prior.rows[0]?.revoked) {
          await client.query(`UPDATE ${this.schema}.sessions SET revoked=TRUE WHERE family_id=$1 AND revoked=FALSE`, [prior.rows[0].family_id]);
          await this.appendAudit(client, { actorId: prior.rows[0].principal_id, action: 'REFRESH_REPLAY_REVOKED', outcome: 'DENIED', correlationId, metadata: { sessionFamilyRevoked: true } });
        } else if (prior.rows[0]) {
          await this.appendAudit(client, { actorId: prior.rows[0].principal_id, action: 'REFRESH_DENIED', outcome: 'DENIED', reason: 'SESSION_EXPIRED', correlationId });
        }
        await client.query('COMMIT');
        return null;
      }

      const old = consumed.rows[0];
      const principalResult = await client.query(
        `SELECT id,username,display_name,status,credential_version FROM ${this.schema}.principals WHERE id=$1 LIMIT 1`, [old.principal_id]
      );
      const row = principalResult.rows[0];
      if (!row || row.status !== 'ACTIVE' || Number(row.credential_version) !== Number(old.credential_version)) {
        await this.appendAudit(client, { actorId: old.principal_id, action: 'REFRESH_DENIED', outcome: 'DENIED', reason: 'PRINCIPAL_INACTIVE_OR_CREDENTIAL_CHANGED', correlationId });
        await client.query('COMMIT');
        return null;
      }

      const principal = publicPrincipal(row);
      const sessionId = newId('pses');
      const refreshToken = randomToken();
      const csrfToken = randomToken(24);
      await client.query(
        `INSERT INTO ${this.schema}.sessions (id,principal_id,family_id,refresh_token_hash,expires_at,revoked,auth_time,credential_version,created_at)
         VALUES ($1,$2,$3,$4,$5,FALSE,$6,$7,$6)`,
        [sessionId, principal.id, old.family_id, hashPlatformRefreshToken(refreshToken), old.expires_at, old.auth_time, principal.credentialVersion]
      );
      await this.appendAudit(client, { actorId: principal.id, action: 'REFRESH_SUCCESS', outcome: 'SUCCESS', correlationId });
      await client.query('COMMIT');
      return { accessToken: await this.accessToken(principal, sessionId), refreshToken, csrfToken, principal, expiresAt: Number(old.expires_at) };
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    } finally { client.release(); }
  }

  async logout(rawRefreshToken: string | undefined, correlationId?: string): Promise<void> {
    if (!rawRefreshToken) return;
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await client.query(
        `UPDATE ${this.schema}.sessions SET revoked=TRUE
         WHERE refresh_token_hash=$1 AND revoked=FALSE RETURNING principal_id`, [hashPlatformRefreshToken(rawRefreshToken)]
      );
      if (result.rows[0]) await this.appendAudit(client, { actorId: result.rows[0].principal_id, action: 'LOGOUT', outcome: 'SUCCESS', correlationId });
      await client.query('COMMIT');
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
      throw error;
    } finally { client.release(); }
  }
}
