import type pg from 'pg';
import type { PlatformTenantAuthClaimsPolicy } from '@plataforma/contracts';
import crypto from 'node:crypto';
import * as openidClient from 'openid-client';
import * as argon2 from '@node-rs/argon2';
import { newId } from '../util/ids.js';
import { createSession } from './sessions.js';
import { signAccessToken } from './tokens.js';
import { withTenant } from '../db/tenant-context.js';
import { allowsTenantAuthMethod, readTenantAuthPolicy } from './tenant-auth-policy.js';
import { decrypt, encrypt } from './crypto.js';
import { OidcError, discoverOidc, issuerForUse } from './oidc-metadata.js';
import { validateIdentityClaimsPolicy } from './identity-claims-policy.js';
import { resolveJitRole } from './identity-role-policy.js';
import { IdentityLinkService } from '../application/identity-link.service.js';
export { OidcError } from './oidc-metadata.js';
export { validateOidcProviderMetadata } from './oidc-metadata.js';

export interface StateCookiePayload { state: string; tenantId: string }

interface PersistedOidcFlow {
  tenant_id: string;
  state_hash: string;
  auth_provider_id: string;
  issuer_url: string;
  client_id: string;
  redirect_uri: string;
  nonce: string;
  pkce_verifier_encrypted: string;
  auth_policy_version: number;
  auth_provider_config_version: number;
  expires_at: number;
  link_invitation_id?: string | null;
}

function hashState(state: string): string {
  return crypto.createHash('sha256').update(state, 'utf8').digest('hex');
}

function decryptProviderSecret(ciphertext: string): string {
  try {
    const secret = decrypt(ciphertext);
    if (!secret) throw new Error('empty secret');
    return secret;
  } catch {
    throw new OidcError('La credencial del proveedor OIDC no se pudo descifrar.', 'OIDC_PROVIDER_SECRET_INVALID');
  }
}

/**
 * Inicia OIDC con PKCE; el verificador se conserva cifrado y el state se consume en DB.
 */
export async function initiateOidcFlow(
  pool: pg.Pool,
  tenantSlug: string,
  redirectUri: string,
  requestedTenantId?: string,
  identityLink?: { invitationId: string; token: string }
): Promise<{ authUrl: string; stateData: StateCookiePayload }> {
  // Resolve a single institution before tenant-scoped RLS context exists.
  // The SQL capability returns only id/slug/status for an exact slug or ID.
  const tenantRes = await pool.query(
    'SELECT id,slug,status FROM lookup_tenant_for_auth($1,$2);',
    [tenantSlug || null, requestedTenantId || null]
  );
  if (tenantRes.rows.length === 0) {
    throw new OidcError(`Tenant no encontrado con slug: ${tenantSlug}`, 'TENANT_NOT_FOUND');
  }
  const tenant = tenantRes.rows[0];
  if (tenant.status !== 'ACTIVE') {
    throw new OidcError('La institución se encuentra inactiva.', 'TENANT_INACTIVE');
  }

  // Policy and provider are selected together in the tenant transaction; a
  // tenant in LOCAL mode must not reach the legacy OIDC fallback/provider.
  const { policy, provider } = await withTenant(pool, tenant.id, async (client) => {
    const currentPolicy = await readTenantAuthPolicy(client);
    if (currentPolicy.mode === 'LOCAL' || !currentPolicy.providerId) {
      throw new OidcError('El acceso OIDC no está habilitado para esta institución.', 'OIDC_METHOD_DISABLED');
    }
    const providerResult = await client.query(
      `SELECT * FROM auth_providers WHERE tenant_id=$1 AND id=$2 AND enabled=TRUE
         AND validation_status='VALID' AND coalesce(client_secret_encrypted,'')<>'' LIMIT 1;`,
      [tenant.id, currentPolicy.providerId]
    );
    if (!providerResult.rows[0]) throw new OidcError('El proveedor OIDC seleccionado no está validado o disponible.', 'OIDC_PROVIDER_UNAVAILABLE');
    return { policy: currentPolicy, provider: providerResult.rows[0] };
  });
  const issuerUrl = String(provider.issuer_url).trim();
  issuerForUse(issuerUrl);
  const clientId = String(provider.client_id);
  const clientSecret = decryptProviderSecret(String(provider.client_secret_encrypted || ''));
  const oidcConfiguration = await discoverOidc(issuerUrl, clientId, clientSecret);
  const authorizationEndpoint = oidcConfiguration.serverMetadata().authorization_endpoint;
  if (!authorizationEndpoint) throw new OidcError('El proveedor no publica el endpoint de autorización.', 'OIDC_METADATA_INVALID');

  // 3. Generar parámetros criptográficos seguros PKCE, state y nonce
  const state = openidClient.randomState();
  const nonce = openidClient.randomNonce();
  const verifier = openidClient.randomPKCECodeVerifier();
  const challenge = await openidClient.calculatePKCECodeChallenge(verifier);

  const createdAt = Date.now();
  const expiresAt = createdAt + 10 * 60 * 1000;
  const stateData = { state, tenantId: tenant.id };
  if (identityLink) {
    const prepared = await new IdentityLinkService(pool).prepareFlow({
      tenantId: tenant.id,
      invitationId: identityLink.invitationId,
      token: identityLink.token,
      flow: {
        stateHash: hashState(state),
        authProviderId: String(provider.id),
        issuerUrl,
        clientId,
        redirectUri,
        nonce,
        pkceVerifierEncrypted: encrypt(verifier),
        authPolicyVersion: Number(policy.version),
        authProviderConfigVersion: Number(provider.config_version || 1),
        expiresAt,
        createdAt
      }
    });
    if (prepared.status !== 'PREPARED') {
      const code = prepared.status === 'TENANT_INACTIVE' ? 'TENANT_INACTIVE' :
        prepared.status === 'POLICY_CHANGED' ? 'AUTH_POLICY_CHANGED' :
        prepared.status === 'PROVIDER_CHANGED' ? 'AUTH_PROVIDER_CHANGED' : 'OIDC_LINK_INVALID';
      throw new OidcError('La invitación de vínculo no está disponible o ya no coincide con la configuración institucional.', code);
    }
  } else {
    await withTenant(pool, tenant.id, async client => {
      await client.query('DELETE FROM oidc_login_flows WHERE tenant_id=$1 AND expires_at<=$2', [tenant.id, createdAt]);
      await client.query(`INSERT INTO oidc_login_flows
        (tenant_id,state_hash,auth_provider_id,issuer_url,client_id,redirect_uri,nonce,pkce_verifier_encrypted,
         auth_policy_version,auth_provider_config_version,expires_at,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [
        tenant.id, hashState(state), provider.id, issuerUrl, clientId, redirectUri, nonce, encrypt(verifier),
        policy.version, Number(provider.config_version || 1), expiresAt, createdAt
      ]);
    });
  }

  const authUrl = new URL(authorizationEndpoint);
  const params = authUrl.searchParams;
  params.set('client_id', clientId);
  params.set('response_type', 'code');
  params.set('redirect_uri', redirectUri);
  params.set('scope', 'openid profile email');
  params.set('state', state);
  params.set('nonce', nonce);
  params.set('code_challenge', challenge);
  params.set('code_challenge_method', 'S256');
  return { authUrl: authUrl.toString(), stateData };
}

/**
 * Procesa OIDC con verificación de firma/claims del cliente openid-client y state consumido atómicamente en DB.
 */
export async function handleOidcCallback(
  pool: pg.Pool,
  params: {
    queryState?: string;
    queryCode?: string;
    stateData?: StateCookiePayload | null;
    userAgent?: string;
    ipAddress?: string;
  }
): Promise<{ accessToken: string; refreshToken: string; user: any; identityLink: boolean }> {
  const { queryState, queryCode, stateData } = params;
  if (!queryState || !queryCode || !stateData?.state || !stateData?.tenantId || queryState !== stateData.state) {
    throw new OidcError('State/código OIDC inválido o ausente.', 'INVALID_STATE');
  }

  // Claim state durably before any network request: only one API process can win.
  const stateHash = hashState(queryState);
  const flow = await withTenant(pool, stateData.tenantId, async client => {
    const result = await client.query(`UPDATE oidc_login_flows SET consumed_at=$3
      WHERE tenant_id=$1 AND state_hash=$2 AND consumed_at IS NULL AND expires_at>$3
      RETURNING tenant_id,state_hash,auth_provider_id,issuer_url,client_id,redirect_uri,nonce,
        pkce_verifier_encrypted,auth_policy_version,auth_provider_config_version,expires_at,link_invitation_id`,
      [stateData.tenantId, stateHash, Date.now()]);
    return result.rows[0] as PersistedOidcFlow | undefined;
  });
  if (!flow) throw new OidcError('El flujo OIDC expiró, ya fue utilizado o no corresponde a esta institución.', 'INVALID_STATE');

  const current = await withTenant(pool, flow.tenant_id, async client => {
    const tenantRes = await client.query('SELECT status FROM tenants WHERE id=$1 FOR SHARE', [flow.tenant_id]);
    if (!tenantRes.rows[0]) return { error: 'TENANT_NOT_FOUND' as const };
    if (tenantRes.rows[0].status !== 'ACTIVE') return { error: 'TENANT_NOT_ACTIVE' as const };
    const policy = await readTenantAuthPolicy(client);
    if (policy.version !== flow.auth_policy_version || !allowsTenantAuthMethod(policy, 'OIDC', flow.auth_provider_id)) {
      return { error: 'AUTH_POLICY_CHANGED' as const };
    }
    const providerResult = await client.query(`SELECT id,client_id,client_secret_encrypted,issuer_url,domain_restriction,
      default_role,config_version FROM auth_providers WHERE tenant_id=$1 AND id=$2 AND enabled=TRUE
      AND upper(type)='OIDC' AND validation_status='VALID' LIMIT 1`, [flow.tenant_id, flow.auth_provider_id]);
    const provider = providerResult.rows[0];
    if (!provider || Number(provider.config_version || 1) !== Number(flow.auth_provider_config_version) ||
        provider.issuer_url !== flow.issuer_url || provider.client_id !== flow.client_id) {
      return { error: 'AUTH_PROVIDER_CHANGED' as const };
    }
    return { policy, provider };
  });
  if ('error' in current) {
    if (current.error === 'TENANT_NOT_FOUND') throw new OidcError('La institución seleccionada no existe.', current.error);
    if (current.error === 'TENANT_NOT_ACTIVE') throw new OidcError('La institución se encuentra inactiva.', current.error);
    throw new OidcError('La política o el proveedor cambió durante el inicio de sesión. Inicia un flujo nuevo.', current.error);
  }

  let claims: Record<string, any>;
  try {
    const clientSecret = decryptProviderSecret(String(current.provider.client_secret_encrypted || ''));
    const configuration = await discoverOidc(flow.issuer_url, flow.client_id, clientSecret);
    const callbackUrl = new URL(flow.redirect_uri);
    callbackUrl.searchParams.set('code', queryCode);
    callbackUrl.searchParams.set('state', queryState);
    const tokenSet = await openidClient.authorizationCodeGrant(configuration, callbackUrl, {
      expectedState: queryState,
      expectedNonce: flow.nonce,
      pkceCodeVerifier: decrypt(flow.pkce_verifier_encrypted)
    });
    const verifiedClaims = tokenSet.claims();
    if (!verifiedClaims || typeof verifiedClaims.sub !== 'string' || !verifiedClaims.sub ||
        verifiedClaims.iss !== flow.issuer_url || !verifiedClaims.aud ||
        !(Array.isArray(verifiedClaims.aud) ? verifiedClaims.aud : [verifiedClaims.aud]).includes(flow.client_id) ||
        verifiedClaims.nonce !== flow.nonce || typeof verifiedClaims.exp !== 'number' ||
        verifiedClaims.exp * 1000 <= Date.now()) {
      throw new Error('verified claims missing or inconsistent');
    }
    claims = verifiedClaims as Record<string, any>;
  } catch (error: any) {
    if (error instanceof OidcError) throw error;
    throw new OidcError('El proveedor no entregó un ID token válido para esta sesión.', 'ID_TOKEN_INVALID');
  }

  // Revalidate policy/provider after the remote exchange, then resolve only an
  // issuer/provider-scoped stable identity. Email is never used as identity.
  return withTenant(pool, flow.tenant_id, async (client) => {
    const tenantRes = await client.query('SELECT status FROM tenants WHERE id = $1 FOR SHARE;', [stateData.tenantId]);
    if (!tenantRes.rows[0]) {
      throw new OidcError('La institución seleccionada no existe.', 'TENANT_NOT_FOUND');
    }
    if (tenantRes.rows[0].status !== 'ACTIVE') {
      throw new OidcError('La institución se encuentra inactiva.', 'TENANT_NOT_ACTIVE');
    }

    const policy = await readTenantAuthPolicy(client);
    if (flow.auth_policy_version !== policy.version ||
        !allowsTenantAuthMethod(policy, 'OIDC', flow.auth_provider_id)) {
      throw new OidcError('La política o el proveedor de acceso cambió durante el inicio de sesión. Inicia el flujo nuevamente.', 'AUTH_POLICY_CHANGED');
    }

    const provRes = await client.query(
      `SELECT id,domain_restriction,default_role,issuer_url,client_id,config_version,provider_kind,claims_policy FROM auth_providers WHERE tenant_id=$1 AND id=$2
         AND enabled=TRUE AND validation_status='VALID' LIMIT 1;`,
      [flow.tenant_id, flow.auth_provider_id]
    );
    const provider = provRes.rows[0];
    if (!provider || provider.issuer_url !== flow.issuer_url || provider.client_id !== flow.client_id ||
        Number(provider.config_version || 1) !== Number(flow.auth_provider_config_version)) {
      throw new OidcError('El proveedor OIDC cambió durante el inicio de sesión. Inicia un flujo nuevo.', 'AUTH_PROVIDER_CHANGED');
    }

    const claimsPolicy = provider.claims_policy && typeof provider.claims_policy === 'object'
      ? provider.claims_policy as PlatformTenantAuthClaimsPolicy
      : { providerKind:'GENERIC_OIDC', jitMode:'VERIFIED_EMAIL' } as const;
    if (provider.provider_kind && provider.provider_kind !== claimsPolicy.providerKind) {
      throw new OidcError('La política de identidad del proveedor no es coherente.', 'AUTH_CLAIMS_POLICY_INVALID');
    }
    const identity = validateIdentityClaimsPolicy(claimsPolicy, claims);
    if (!identity.valid) {
      throw new OidcError('La identidad recibida no cumple la política autorizada por la institución.', identity.code);
    }
    const email = identity.contactEmail || '';

    if (flow.link_invitation_id && provider.domain_restriction && !email) {
      throw new OidcError('El proveedor requiere un correo institucional para autorizar el vínculo.', 'DOMAIN_RESTRICTED');
    }
    if (provider.domain_restriction && email) {
      const allowed = provider.domain_restriction.toLowerCase();
      const userDomain = email.split('@')[1];
      if (userDomain !== allowed && !userDomain.endsWith(`.${allowed}`)) {
        throw new OidcError(
          `El dominio ${userDomain} no está autorizado para este inicio de sesión. Requerido: ${allowed}`,
          'DOMAIN_RESTRICTED'
        );
      }
    }

    let user: any;
    if (flow.link_invitation_id) {
      const linked = await new IdentityLinkService(pool).consumeInTransaction(client, {
        tenantId: flow.tenant_id,
        invitationId: flow.link_invitation_id,
        stateHash: flow.state_hash,
        authProviderId: flow.auth_provider_id,
        issuerUrl: flow.issuer_url,
        providerUserId: identity.providerUserId,
        now: Date.now()
      });
      if (linked.status !== 'LINKED' && linked.status !== 'ALREADY_LINKED') {
        const code = linked.status === 'POLICY_CHANGED' ? 'AUTH_POLICY_CHANGED' :
          linked.status === 'PROVIDER_CHANGED' ? 'AUTH_PROVIDER_CHANGED' :
          linked.status === 'IDENTITY_ALREADY_LINKED' ? 'OIDC_IDENTITY_ALREADY_LINKED' :
          linked.status === 'USER_INACTIVE' ? 'USER_INACTIVE' : 'OIDC_LINK_INVALID';
        throw new OidcError('La invitación de vínculo ya no está disponible para esta identidad.', code);
      }
      const linkedUser = await client.query(
        'SELECT * FROM users WHERE tenant_id=$1 AND id=$2',
        [flow.tenant_id, linked.userId]
      );
      user = linkedUser.rows[0] || null;
      if (!user) throw new OidcError('La cuenta institucional vinculada no está disponible.', 'OIDC_LINK_INVALID');
    } else {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`${flow.tenant_id}:${flow.auth_provider_id}:${flow.issuer_url}:${identity.providerUserId}`]);
      const identRes = await client.query(
        `SELECT u.* FROM users u JOIN auth_identities ai
           ON u.tenant_id = ai.tenant_id AND u.id = ai.user_id
         WHERE ai.tenant_id=$1 AND ai.provider_type='OIDC' AND ai.auth_provider_id=$2
           AND ai.issuer_url=$3 AND ai.provider_user_id=$4;`,
        [flow.tenant_id, flow.auth_provider_id, flow.issuer_url, identity.providerUserId]
      );

      user = identRes.rows[0] || null;
      if (!user) {
        if (!identity.jitAllowed) {
          if (identity.providerKind === 'GENERIC_OIDC' && claimsPolicy.providerKind === 'GENERIC_OIDC' && claimsPolicy.jitMode === 'VERIFIED_EMAIL') {
            throw new OidcError('Se requiere un correo verificado para crear una cuenta institucional nueva.', 'VERIFIED_EMAIL_REQUIRED');
          }
          throw new OidcError('La identidad fue verificada, pero requiere que la institución la vincule o aprovisione antes de iniciar sesión.', 'OIDC_ACCOUNT_LINK_REQUIRED');
        }
        if (!email || !identity.emailVerified) throw new OidcError('Se requiere un correo verificado para crear una cuenta institucional nueva.', 'VERIFIED_EMAIL_REQUIRED');
        const existingEmail = await client.query('SELECT id FROM users WHERE tenant_id=$1 AND lower(btrim(email))=$2 LIMIT 1', [flow.tenant_id, email]);
        if (existingEmail.rows[0]) throw new OidcError('La cuenta ya existe; un administrador debe vincularla explícitamente con este proveedor.', 'OIDC_ACCOUNT_LINK_REQUIRED');
        const roleResolution = resolveJitRole(provider.default_role);
        if (!roleResolution.valid || roleResolution.role === 'admin') {
          throw new OidcError('El rol predeterminado del proveedor no es válido para aprovisionar una cuenta.', 'OIDC_DEFAULT_ROLE_INVALID');
        }
        const defaultRole = roleResolution.role;
        const newUserId = newId('usr');
        const now = Date.now();
        await client.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
          VALUES($1,$2,$3,$4,$5,'oidc','ACTIVE',$6)`, [newUserId, flow.tenant_id, email, claims.name || email, defaultRole, now]);
        await client.query(`INSERT INTO auth_identities
          (id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
          VALUES($1,$2,$3,'OIDC',$4,$5,$6,$7,$7)`,
          [newId('idt'), flow.tenant_id, newUserId, identity.providerUserId, provider.id, flow.issuer_url, now]);
        user = { id:newUserId, tenant_id:flow.tenant_id, email, name:claims.name || email, role:defaultRole, status:'ACTIVE' };
      }
    }

    if (user.status !== 'ACTIVE') {
      throw new OidcError('La cuenta de usuario está inactiva o suspendida.', 'USER_INACTIVE');
    }

    const sessionRes = await createSession(client, {
      tenantId: flow.tenant_id,
      userId: user.id,
      userAgent: params.userAgent,
      ipAddress: params.ipAddress,
      authMethod: 'OIDC',
      authPolicyVersion: policy.version,
      authProviderId: provider.id
    });
    const accessToken = await signAccessToken({
      sub: user.id,
      tid: user.tenant_id,
      role: user.role,
      sid: sessionRes.session.id,
      email: user.email
    });
    return { accessToken, refreshToken: sessionRes.rawRefreshToken, user, identityLink: Boolean(flow.link_invitation_id) };
  });
}

/**
 * Autenticación local mediante usuario y contraseña con Argon2id.
 */
export async function handleLocalLogin(
  pool: pg.Pool,
  params: {
    tenantId: string;
    email: string;
    password: string;
    userAgent?: string;
    ipAddress?: string;
  }
): Promise<{ accessToken: string; refreshToken: string; user: any }> {
  const { tenantId, email, password } = params;
  const cleanEmail = (email || '').toLowerCase().trim();
  return withTenant(pool, tenantId, async (client) => {
    const tenantRes = await client.query('SELECT status FROM tenants WHERE id = $1 FOR SHARE;', [tenantId]);
    if (!tenantRes.rows[0]) {
      throw new OidcError('La institución seleccionada no existe.', 'TENANT_NOT_FOUND');
    }
    if (tenantRes.rows[0].status !== 'ACTIVE') {
      throw new OidcError('La institución se encuentra inactiva.', 'TENANT_NOT_ACTIVE');
    }
    const policy = await readTenantAuthPolicy(client);
    if (!allowsTenantAuthMethod(policy, 'LOCAL')) {
      throw new OidcError('El acceso local con contraseña no está habilitado para esta institución.', 'LOCAL_METHOD_DISABLED');
    }
    // El principal de conexión opera con app_rw y contexto RLS para este tenant.
    const userRes = await client.query(
      `SELECT u.* FROM users u
       INNER JOIN tenants t ON t.id = u.tenant_id AND t.status = 'ACTIVE'
       WHERE u.tenant_id = $1 AND lower(btrim(u.email)) = $2;`,
      [tenantId, cleanEmail]
    );

    if (userRes.rows.length === 0) {
      throw new OidcError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
    }

    const user = userRes.rows[0];
    if (user.status !== 'ACTIVE') {
      throw new OidcError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
    }

    const identRes = await client.query(
      "SELECT password_hash FROM auth_identities WHERE tenant_id = $1 AND user_id = $2 AND provider_type = 'LOCAL';",
      [tenantId, user.id]
    );

    if (identRes.rows.length === 0 || !identRes.rows[0].password_hash) {
      throw new OidcError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
    }

    const isMatch = await argon2.verify(identRes.rows[0].password_hash, password);
    if (!isMatch) {
      throw new OidcError('Credenciales inválidas.', 'INVALID_CREDENTIALS');
    }

    const sessionRes = await createSession(client, {
      tenantId,
      userId: user.id,
      userAgent: params.userAgent,
      ipAddress: params.ipAddress,
      authMethod: 'LOCAL',
      authPolicyVersion: policy.version
    });

    const accessToken = await signAccessToken({
      sub: user.id,
      tid: user.tenant_id,
      role: user.role,
      sid: sessionRes.session.id,
      email: user.email
    });

    return { accessToken, refreshToken: sessionRes.rawRefreshToken, user };
  });
}
