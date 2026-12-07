#!/usr/bin/env node
import 'dotenv/config';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { loadPlatformConfig } from '../apps/api/dist/config/platform-config.js';
import { createPlatformPool, assertPlatformDbRole } from '../apps/api/dist/db/platform-pool.js';
import { PlatformAuthService } from '../apps/api/dist/security/platform-auth.service.js';
import { createTenantAiCredentialCodec } from '../apps/api/dist/security/tenant-ai-credential-codec.js';

const PROVIDERS = Object.freeze({
  deepseek: 'deepseek_api_key_enc',
  openai: 'openai_api_key_enc',
  gemini: 'gemini_api_key_enc'
});
const PROVIDER_NAMES = Object.keys(PROVIDERS);
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const LOOPBACKS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const SCRIPT_PATH = fileURLToPath(import.meta.url);

function fail(code) {
  const error = new Error(code);
  error.code = code;
  throw error;
}

export function parseRotationArgs(argv = process.argv.slice(2)) {
  const result = { mode: 'plan', tenantIds: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--mode') result.mode = argv[++index];
    else if (arg === '--tenant') result.tenantIds.push(argv[++index]);
    else fail('INVALID_ARGUMENTS');
  }
  if (!['inventory', 'plan', 'apply', 'resume'].includes(result.mode)) fail('INVALID_MODE');
  if (!result.tenantIds.length || result.tenantIds.some(id => !ID_RE.test(id))) fail('TENANT_ALLOWLIST_REQUIRED');
  return result;
}

export function validateLocalTarget(connectionString, env = process.env, tenantIds = []) {
  let url;
  try { url = new URL(connectionString); } catch { fail('MAINTENANCE_DATABASE_URL_INVALID'); }
  const dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  const allowedDbs = new Set((env.PLATFORM_AI_ROTATION_ALLOWED_DATABASES || '').split(',').map(value => value.trim()).filter(Boolean));
  const allowedTenants = new Set((env.PLATFORM_AI_ROTATION_ALLOWED_TENANTS || '').split(',').map(value => value.trim()).filter(Boolean));
  if (env.NODE_ENV === 'production' || !LOOPBACKS.has(url.hostname) || !/(test|disposable|isolated)/i.test(dbName) || !allowedDbs.has(dbName)) {
    fail('MAINTENANCE_TARGET_NOT_ALLOWLISTED');
  }
  if (!tenantIds.length || tenantIds.some(id => !ID_RE.test(id) || !allowedTenants.has(id))) fail('TENANT_ALLOWLIST_REQUIRED');
  return { database: dbName, tenantIds: [...new Set(tenantIds)] };
}

export async function authenticatePlatformSession(authService, token) {
  if (!token || typeof token !== 'string') fail('PLATFORM_SESSION_REQUIRED');
  const principal = await authService.authenticate(token);
  if (!principal || principal.status !== 'ACTIVE' || principal.role !== 'platform_admin') fail('PLATFORM_SESSION_INVALID');
  return principal;
}

/** Authenticate before creating/using the maintenance connection. */
export async function withAuthorizedMaintenance({ authService, accessToken, openMaintenancePool, operation }) {
  const principal = await authenticatePlatformSession(authService, accessToken);
  const maintenancePool = await openMaintenancePool();
  try { return await operation({ principal, maintenancePool }); }
  finally { await maintenancePool.end(); }
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left), 'utf8');
  const b = Buffer.from(String(right), 'utf8');
  try { return a.length === b.length && crypto.timingSafeEqual(a, b); }
  finally { a.fill(0); b.fill(0); }
}

function readCredential(value) {
  return value && typeof value === 'object' ? value : {};
}

function clearSnapshot(snapshot) {
  if (!snapshot?.credentials) return;
  for (const provider of PROVIDER_NAMES) {
    const entry = snapshot.credentials[provider];
    if (entry && typeof entry === 'object') entry.encrypted = null;
  }
}

function clearSecrets(secrets) {
  if (!secrets) return;
  for (const provider of Object.keys(secrets)) secrets[provider] = '';
}

export function analyzeCredentialSnapshot(snapshot, codec) {
  if (!snapshot || snapshot.status !== 'OK' || !snapshot.credentials) fail('TENANT_AI_CONFIG_UNAVAILABLE');
  const patch = {};
  const secrets = {};
  const summary = { v1: 0, aiv2: 0, corrupt: 0, alreadyCurrent: 0, toRotate: 0 };
  for (const provider of PROVIDER_NAMES) {
    const field = PROVIDERS[provider];
    const entry = readCredential(snapshot.credentials[provider]);
    const encrypted = typeof entry.encrypted === 'string' ? entry.encrypted : '';
    if (encrypted.startsWith('v1:')) summary.v1 += 1;
    else if (encrypted.startsWith('aiv2:')) summary.aiv2 += 1;
    else if (encrypted) { summary.corrupt += 1; continue; }

    let secret = '';
    if (encrypted) {
      try {
        secret = codec.decrypt(encrypted, { tenantId: snapshot.tenantId, provider, field });
      } catch { summary.corrupt += 1; continue; }
    }
    if (!secret) continue;
    secrets[provider] = secret;
    if (encrypted.startsWith('aiv2:')) {
      summary.alreadyCurrent += 1;
      continue;
    }
    try { patch[field] = codec.encrypt(secret, { tenantId: snapshot.tenantId, provider, field }); }
    catch { fail('TENANT_AI_ENCRYPTION_UNAVAILABLE'); }
    summary.toRotate += 1;
  }
  return { patch, secrets, summary };
}

export async function readSnapshot(client, controlSchema, actorId, tenantId, reason) {
  const schema = String(controlSchema || '');
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) fail('CONTROL_SCHEMA_INVALID');
  const result = await client.query(`SELECT "${schema}".platform_read_tenant_ai_credentials_for_rotation($1,$2,$3) AS snapshot`, [actorId, tenantId, reason]);
  return result.rows[0]?.snapshot;
}

async function beginMaintenance(client) {
  await client.query('BEGIN');
  try { await client.query('SET LOCAL ROLE platform_ai_maintenance'); }
  catch (error) { await client.query('ROLLBACK'); throw error; }
}

export async function createDryRunPlan({ pool, controlSchema, actorId, tenantIds, reason, codec, now = () => Date.now() }) {
  const rows = [];
  const client = await pool.connect();
  try {
    await beginMaintenance(client);
    for (const tenantId of tenantIds) {
      const snapshot = await readSnapshot(client, controlSchema, actorId, tenantId, reason);
      if (!snapshot || snapshot.status !== 'OK') {
        rows.push({ tenantId, status: snapshot?.status || 'UNAVAILABLE', version: snapshot?.version ?? null });
        continue;
      }
      const analysis = analyzeCredentialSnapshot(snapshot, codec);
      const summary = analysis.summary;
      clearSecrets(analysis.secrets);
      clearSnapshot(snapshot);
      rows.push({ tenantId, status: summary.corrupt ? 'BLOCKED_CORRUPT' : summary.toRotate ? 'READY' : 'CURRENT', version: Number(snapshot.configVersion), summary });
    }
    return { generatedAt: now(), rows };
  } finally {
    try { await client.query('ROLLBACK'); } catch { /* transaction already closed */ }
    client.release();
  }
}

function writeReceipt(filePath, receipt) {
  const absolute = path.resolve(filePath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  const temporary = `${absolute}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, JSON.stringify(receipt, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try { fs.renameSync(temporary, absolute); }
  catch (error) { try { fs.unlinkSync(temporary); } catch { /* ignore cleanup failure */ } throw error; }
}

function verifyReadback(snapshot, expected, codec) {
  if (!snapshot || snapshot.status !== 'OK') fail('ROTATION_READBACK_MISSING');
  for (const provider of PROVIDER_NAMES) {
    if (!expected[provider]) continue;
    const entry = readCredential(snapshot.credentials?.[provider]);
    if (typeof entry.encrypted !== 'string' || !entry.encrypted.startsWith('aiv2:')) fail('ROTATION_FORMAT_MISMATCH');
    let actual;
    try { actual = codec.decrypt(entry.encrypted, { tenantId: snapshot.tenantId, provider, field: PROVIDERS[provider] }); }
    catch { fail('ROTATION_READBACK_UNDECRYPTABLE'); }
    if (!safeEqual(actual, expected[provider])) fail('ROTATION_READBACK_MISMATCH');
    actual = '';
  }
}

export async function rotateTenantRows({ pool, controlSchema, actorId, tenantIds, reason, codec, stateFile, mode = 'apply', now = () => Date.now() }) {
  if (!['apply', 'resume'].includes(mode)) fail('ROTATION_MODE_INVALID');
  if (!stateFile) fail('ROTATION_STATE_FILE_REQUIRED');
  let receipt = { mode, completed: {}, startedAt: now() };
  if (mode === 'resume' && fs.existsSync(stateFile)) {
    try { receipt = JSON.parse(fs.readFileSync(stateFile, 'utf8')); } catch { fail('ROTATION_RECEIPT_INVALID'); }
    if (!receipt || typeof receipt.completed !== 'object' || Array.isArray(receipt.completed)) fail('ROTATION_RECEIPT_INVALID');
  }
  const rows = [];
  for (const tenantId of tenantIds) {
    const client = await pool.connect();
    let currentSecrets = {};
    try {
      await beginMaintenance(client);
      const snapshot = await readSnapshot(client, controlSchema, actorId, tenantId, reason);
      if (!snapshot || snapshot.status !== 'OK') fail('TENANT_AI_CONFIG_UNAVAILABLE');
      const analysis = analyzeCredentialSnapshot(snapshot, codec);
      if (analysis.summary.corrupt) { clearSecrets(analysis.secrets); clearSnapshot(snapshot); fail('TENANT_AI_CREDENTIAL_UNREADABLE'); }
      currentSecrets = analysis.secrets;
      if (!analysis.summary.toRotate) {
        clearSnapshot(snapshot);
        await client.query('COMMIT');
        rows.push({ tenantId, status: 'CURRENT', version: Number(snapshot.configVersion) });
        receipt.completed[tenantId] = { status: 'CURRENT', version: Number(snapshot.configVersion), recordedAt: now() };
        writeReceipt(stateFile, receipt);
        continue;
      }
      const result = await client.query(`SELECT "${controlSchema}".platform_rotate_tenant_ai_credentials($1,$2,$3,$4::jsonb,$5,$6) AS result`,
        [actorId, tenantId, Number(snapshot.configVersion), JSON.stringify(analysis.patch), reason, now()]);
      clearSnapshot(snapshot);
      const rotation = result.rows[0]?.result;
      if (rotation?.status !== 'ROTATED') fail(rotation?.status === 'VERSION_CONFLICT' ? 'ROTATION_VERSION_CONFLICT' : 'ROTATION_FAILED');
      const readback = await readSnapshot(client, controlSchema, actorId, tenantId, reason);
      verifyReadback(readback, currentSecrets, codec);
      await client.query('COMMIT');
      const statusRow = { tenantId, status: 'ROTATED', previousVersion: Number(snapshot.configVersion), version: Number(rotation.version), providers: Object.keys(analysis.patch).map(key => Object.keys(PROVIDERS).find(provider => PROVIDERS[provider] === key)).filter(Boolean) };
      rows.push(statusRow);
      receipt.completed[tenantId] = { ...statusRow, recordedAt: now() };
      writeReceipt(stateFile, receipt);
    } catch (error) {
      try { await client.query('ROLLBACK'); } catch { /* preserve original failure */ }
      rows.push({ tenantId, status: 'FAILED', code: error.code || 'ROTATION_FAILED' });
      throw error;
    } finally {
      for (const provider of Object.keys(currentSecrets)) currentSecrets[provider] = '';
      client.release();
    }
  }
  return { rows, completed: Object.keys(receipt.completed).length };
}

async function main() {
  let args;
  try { args = parseRotationArgs(); }
  catch (error) { console.error(JSON.stringify({ status: 'REJECTED', code: error.code || 'INVALID_ARGUMENTS' })); process.exitCode = 2; return; }
  const env = process.env;
  const reason = env.PLATFORM_AI_ROTATION_REASON;
  if (!reason || reason.trim().length < 3 || reason.length > 200) { console.error(JSON.stringify({ status: 'REJECTED', code: 'ROTATION_REASON_REQUIRED' })); process.exitCode = 2; return; }
  const config = loadPlatformConfig(env);
  const target = validateLocalTarget(env.PLATFORM_MAINTENANCE_DATABASE_URL, env, args.tenantIds);
  const platformPool = createPlatformPool(config);
  let maintenancePool;
  try {
    await assertPlatformDbRole(platformPool, config.controlSchema);
    const auth = new PlatformAuthService(platformPool, { schema: config.controlSchema, jwtSecret: config.jwtSecret,
      accessTtlSeconds: config.accessTtlSeconds, sessionTtlMs: config.sessionTtlMs });
    const actor = await authenticatePlatformSession(auth, env.PLATFORM_MAINTENANCE_ACCESS_TOKEN);
    maintenancePool = new pg.Pool({ connectionString: env.PLATFORM_MAINTENANCE_DATABASE_URL, max: 2, application_name: 'daniela-tenant-ai-rotation' });
    const roleCheck = await maintenancePool.query(`SELECT current_user AS username, r.rolsuper, r.rolbypassrls, r.rolinherit, r.rolconnlimit,
      pg_has_role(current_user,'app_rw','MEMBER') app_member,
      pg_has_role(current_user,'platform_rw','MEMBER') platform_member,
      pg_has_role(current_user,'platform_provisioner','MEMBER') provisioner_member
      FROM pg_roles r WHERE r.rolname=current_user`);
    const role = roleCheck.rows[0];
    if (!role || role.username !== 'platform_ai_maintenance_executor' || role.rolsuper || role.rolbypassrls || role.rolinherit || role.app_member || role.platform_member || role.provisioner_member) fail('MAINTENANCE_ROLE_INVALID');
    if (role.rolconnlimit === 0) fail('MAINTENANCE_ROLE_LOCKED');
    const codec = createTenantAiCredentialCodec({ keyring: config.tenantAiKeyring, legacyAppKek: config.appKek });
    let output;
    if (args.mode === 'inventory' || args.mode === 'plan') {
      output = await createDryRunPlan({ pool: maintenancePool, controlSchema: config.controlSchema, actorId: actor.id,
        tenantIds: target.tenantIds, reason, codec });
      output = { mode: args.mode, database: target.database, ...output };
    } else {
      output = await rotateTenantRows({ pool: maintenancePool, controlSchema: config.controlSchema, actorId: actor.id,
        tenantIds: target.tenantIds, reason, codec, stateFile: env.PLATFORM_AI_ROTATION_STATE_FILE, mode: args.mode });
      output = { mode: args.mode, database: target.database, ...output };
    }
    console.log(JSON.stringify(output));
  } catch (error) {
    console.error(JSON.stringify({ status: 'STOPPED', code: error.code || 'ROTATION_FAILED' }));
    process.exitCode = 1;
  } finally {
    if (maintenancePool) await maintenancePool.end();
    await platformPool.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SCRIPT_PATH)) {
  main().catch(() => { console.error(JSON.stringify({ status: 'STOPPED', code: 'ROTATION_FAILED' })); process.exitCode = 1; });
}
