import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import type pg from 'pg';

function qualifiedSchema(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Esquema de control inválido.');
  return `"${value}"`;
}

function id(prefix: string): string { return `${prefix}_${crypto.randomBytes(16).toString('hex')}`; }

function normalizeUsername(value: string): string {
  const username = value.trim().normalize('NFKC');
  if (!/^[\p{L}\p{N}._-]{3,80}$/u.test(username)) throw new Error('El usuario debe tener 3–80 caracteres alfanuméricos, punto, guion o guion bajo.');
  return username;
}

function assertPassword(value: string): void {
  if (typeof value !== 'string' || value.length < 12 || value.length > 1024) throw new Error('La contraseña debe tener al menos 12 caracteres.');
}

async function auditLocalOperator(client: pg.PoolClient, schema: string, action: string, entityId: string): Promise<void> {
  await client.query(
    `INSERT INTO ${schema}.audit_events
     (id,actor_id,actor_username_hash,actor_source,action,entity,entity_id,outcome,reason,correlation_id,metadata,created_at)
     VALUES ($1,NULL,NULL,'LOCAL_OPERATOR_CLI',$2,'platform_auth',$3,'SUCCESS',NULL,$4,$5,$6)`,
    [`paud_${crypto.randomBytes(16).toString('hex')}`, action, entityId,
     `local_${crypto.randomBytes(12).toString('hex')}`, JSON.stringify({ actorSource: 'LOCAL_OPERATOR_CLI' }), Date.now()]
  );
}

export async function bootstrapPlatformAdmin(pool: pg.Pool, schemaName: string, input: {
  action: 'create' | 'reset-password'; username: string; password: string;
}): Promise<{ status: 'CREATED' | 'ALREADY_EXISTS' | 'PASSWORD_RESET'; principalId: string }> {
  const schema = qualifiedSchema(schemaName);
  const username = normalizeUsername(input.username);
  assertPassword(input.password);
  const passwordHash = await argon2.hash(input.password);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT pg_advisory_xact_lock(hashtext('daniela-platform-bootstrap'))");

    if (input.action === 'reset-password') {
      const result = await client.query(
        `SELECT p.id FROM ${schema}.principals p JOIN ${schema}.identities i ON i.principal_id=p.id AND i.provider_type='LOCAL'
         WHERE lower(p.username)=lower($1) FOR UPDATE OF p`, [username]
      );
      const principal = result.rows[0];
      if (!principal) throw new Error('No existe un administrador global LOCAL con ese usuario.');
      await client.query(`UPDATE ${schema}.identities SET password_hash=$2,updated_at=$3 WHERE principal_id=$1 AND provider_type='LOCAL'`, [principal.id, passwordHash, Date.now()]);
      await client.query(`UPDATE ${schema}.principals SET credential_version=credential_version+1,updated_at=$2 WHERE id=$1`, [principal.id, Date.now()]);
      await client.query(`UPDATE ${schema}.sessions SET revoked=TRUE WHERE principal_id=$1 AND revoked=FALSE`, [principal.id]);
      await auditLocalOperator(client, schema, 'LOCAL_OPERATOR_PASSWORD_RESET', principal.id);
      await client.query('COMMIT');
      return { status: 'PASSWORD_RESET', principalId: principal.id };
    }

    const anyPrincipal = await client.query(`SELECT id,username FROM ${schema}.principals ORDER BY created_at LIMIT 1`);
    if (anyPrincipal.rows[0]) {
      if (anyPrincipal.rows[0].username.toLocaleLowerCase('en-US') === username.toLocaleLowerCase('en-US')) {
        await client.query('COMMIT');
        return { status: 'ALREADY_EXISTS', principalId: anyPrincipal.rows[0].id };
      }
      throw new Error('El bootstrap inicial ya se consumió; usa la acción local de recuperación.');
    }

    const now = Date.now();
    const principalId = id('padmin');
    const identityId = id('pident');
    await client.query(
      `INSERT INTO ${schema}.principals (id,username,display_name,role,status,credential_version,created_at,updated_at)
       VALUES ($1,$2,$2,'platform_admin','ACTIVE',1,$3,$3)`, [principalId, username, now]
    );
    await client.query(
      `INSERT INTO ${schema}.identities (id,principal_id,provider_type,password_hash,created_at,updated_at)
       VALUES ($1,$2,'LOCAL',$3,$4,$4)`, [identityId, principalId, passwordHash, now]
    );
    await auditLocalOperator(client, schema, 'LOCAL_OPERATOR_BOOTSTRAP', principalId);
    await client.query('COMMIT');
    return { status: 'CREATED', principalId };
  } catch (error) {
    try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
    throw error;
  } finally {
    client.release();
    input.password = '';
  }
}
