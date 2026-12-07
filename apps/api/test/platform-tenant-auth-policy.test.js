import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import * as argon2 from '@node-rs/argon2';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';
import { createOidcTestIdp } from './helpers/oidc-test-idp.js';

function captureCookies(headers, jar = new Map()) {
  for (const line of headers.getSetCookie()) {
    const [pair, ...attrs] = line.split(';').map(value => value.trim());
    const separator = pair.indexOf('=');
    const name = pair.slice(0, separator);
    if (attrs.some(value => /^max-age=0$/i.test(value))) jar.delete(name);
    else jar.set(name, pair.slice(separator + 1));
  }
  return jar;
}
function cookieHeader(jar) { return [...jar].map(([name, value]) => `${name}=${value}`).join('; '); }

test('AP-09-03 política de acceso tenant A/B, sesiones, refresh y último acceso local', async t => {
  const original = Object.fromEntries(['DATABASE_URL','TEST_DATABASE_URL','DEFAULT_TENANT_ID','NODE_ENV','APP_KEK','AUTH_MAIL_READY'].map(key => [key, process.env[key]]));
  let apiPool;
  await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    const scopedUrl = new URL(testUrl);
    scopedUrl.searchParams.set('options', `-c search_path=${schemaName},public`);
    process.env.DATABASE_URL = scopedUrl.href;
    process.env.TEST_DATABASE_URL = scopedUrl.href;
    process.env.NODE_ENV = 'test';
    process.env.APP_KEK = 'AP09-05-shared-fixture-encryption-key-2026';
    process.env.AUTH_MAIL_READY = 'false';

    const [{ app }, { config: apiConfig }, poolModule, { signAccessToken }, { encrypt }, platformModules] = await Promise.all([
      import('../dist/server.js'), import('../dist/config.js'), import('../dist/db/pool.js'), import('../dist/security/tokens.js'),
      import('../dist/security/crypto.js'),
      Promise.all([import('../dist/config/platform-config.js'), import('../dist/platform-app.js'), import('../dist/security/platform-bootstrap.service.js')])
    ]);
    const [{ loadPlatformConfig }, { createPlatformApp }, { bootstrapPlatformAdmin }] = platformModules;
    apiPool = poolModule;
    apiConfig.NODE_ENV = 'test';
    apiConfig.AUTH_MODE = 'local';

    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: runtimePool, connectionString }) => {
      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantA = `ap09pa_${suffix}`;
      const tenantB = `ap09pb_${suffix}`;
      const providerB = `ap09pv_${suffix}`;
      const adminA = `ap09ua_${suffix}`;
      const adminB = `ap09ub_${suffix}`;
      const emailA = `admin-a-${suffix}@example.test`;
      const emailB = `admin-b-${suffix}@example.test`;
      const password = `AP09-03-${suffix}-local-password`;
      const passwordHash = await argon2.hash(password);
      const now = Date.now();
      const oidcIdp = await createOidcTestIdp({ clientId:'ap09-client', clientSecret:'ap09-client-secret' });
      const idpInfo = await oidcIdp.listen();
      process.env.DEFAULT_TENANT_ID = tenantA;

      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'Tenant política A','','ACTIVE',$3,$3),($2,$2,'Tenant política B','','ACTIVE',$3,$3)`, [tenantA, tenantB, now]);
      for (const [tenantId, userId, email] of [[tenantA, adminA, emailA], [tenantB, adminB, emailB]]) {
        await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
          VALUES($1,$2,$3,'Administrador de prueba','admin','local','ACTIVE',$4)`, [userId, tenantId, email, now]);
        await ownerPool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
          VALUES($1,$2,$3,'LOCAL',$4,$5,$6,$6)`, [`ap09id_${userId}`, tenantId, userId, email, passwordHash, now]);
      }
      await ownerPool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
        VALUES($1,$2,'IdP de prueba','OIDC',TRUE,FALSE,'ap09-client',$4,
          $5,'','docente',$3,$3,1,'VALID',$3)`, [providerB, tenantB, now, encrypt('ap09-client-secret'), idpInfo.url]);
      await ownerPool.query(`INSERT INTO auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,auth_provider_id,issuer_url,created_at,updated_at)
        VALUES($1,$2,$3,'OIDC',$4,$5,$6,$7,$7)`, [`ap09oidc_${suffix}`, tenantB, adminB, `sub_admin_${suffix}`, providerB, idpInfo.url, now]);

      const apiDb = await poolModule.getDbPool().query(
        `SELECT current_schema() AS schema,current_setting('search_path') AS path,
           (SELECT count(*)::int FROM tenants WHERE id=$1) AS tenant_count`, [tenantA]);
      assert.equal(apiDb.rows[0].tenant_count, 1, `el pool institucional debe apuntar al fixture: ${JSON.stringify(apiDb.rows[0])}`);

      const account = { username: `ap09pa_${suffix}`, password: 'AP09-03-platform-password-2026!' };
      const origin = `http://127.0.0.1:${43000 + crypto.randomInt(1000)}`;
      const platformConfig = loadPlatformConfig({ NODE_ENV:'test', APP_KEK:process.env.APP_KEK, PLATFORM_DATABASE_URL:connectionString,
        PLATFORM_JWT_SECRET:crypto.randomBytes(40).toString('hex'), PLATFORM_CONTROL_SCHEMA:platformSchemaName,
        PLATFORM_ALLOWED_ORIGINS:`${origin},http://localhost:3000`, PLATFORM_COOKIE_SECURE:'false' });
      await bootstrapPlatformAdmin(runtimePool, platformSchemaName, { action:'create', ...account });
      const platformApp = createPlatformApp(runtimePool, platformConfig);
      const platformServer = await new Promise(resolve => {
        const server = platformApp.listen(0, '127.0.0.1', () => resolve(server));
      });
      const jar = new Map();
      async function platformCall(path, { method='GET', body, write=false, cookies=jar } = {}) {
        const headers = new Headers({ origin, ...(body === undefined ? {} : { 'content-type':'application/json' }) });
        if (cookies.size) headers.set('cookie', cookieHeader(cookies));
        if (write && cookies.has('platform_csrf')) headers.set('x-platform-csrf', cookies.get('platform_csrf'));
        const response = await fetch(`http://127.0.0.1:${platformServer.address().port}${path}`, {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body)
        });
        captureCookies(response.headers, cookies);
        return { response, body: await response.json().catch(() => null) };
      }

      try {
        const platformLogin = await platformCall('/api/v1/platform/auth/login', { method:'POST', body:account });
        assert.equal(platformLogin.response.status, 200);
        const authPathB = `/api/v1/platform/tenants/${tenantB}/auth-settings`;
        const initial = await platformCall(authPathB);
        assert.equal(initial.response.status, 200, JSON.stringify(initial.body));
        assert.equal(initial.body.policy.mode, 'LOCAL');
        assert.equal(initial.body.providers[0].id, providerB);
        assert.equal(initial.body.providers[0].providerKind, 'GENERIC_OIDC', 'las filas legacy se clasifican genéricamente sin inferir issuer/nombre');
        assert.deepEqual(initial.body.providers[0].claimsPolicy, { providerKind:'GENERIC_OIDC', jitMode:'VERIFIED_EMAIL' });
        assert.deepEqual(initial.body.policy.pocAccess, {
          enabled:false, startsAt:null, endsAt:null, channels:[], allowInstitutionalHandoff:false
        }, 'PA01-T03: una política legacy se lee con overlay piloto disabled');
        const authPathA = `/api/v1/platform/tenants/${tenantA}/auth-settings`;
        const entraProviderA = `ap09ea_${suffix}`;
        const googleProviderB = `ap09gb_${suffix}`;
        await t.test('ID01b-T01: persiste políticas de claims por tenant, aplica CAS y no expone secretos', async () => {
          const entraPolicy = { providerKind:'ENTRA', allowedDirectoryIds:['11111111-2222-4333-8444-555555555555'], jitMode:'DISABLED' };
          const googlePolicy = { providerKind:'GOOGLE_WORKSPACE', allowedHostedDomains:['example.test'], jitMode:'DISABLED' };
          const createEntra = await platformCall(`/api/v1/platform/tenants/${tenantA}/auth-providers/${entraProviderA}`, {
            method:'PUT', write:true, body:{ expectedVersion:0, name:'Entra A', clientId:'entra-a',
              issuer:'https://login.microsoftonline.com/common/v2.0', domainRestriction:'', defaultRole:'estudiante', enabled:false,
              clientSecret:{ action:'preserve' }, providerKind:'ENTRA', claimsPolicy:entraPolicy }
          });
          assert.equal(createEntra.response.status, 200, JSON.stringify(createEntra.body));
          assert.equal(createEntra.body.provider.providerKind, 'ENTRA');
          assert.deepEqual(createEntra.body.provider.claimsPolicy, entraPolicy);
          assert.equal(JSON.stringify(createEntra.body).includes('client_secret'), false);

          const createGoogle = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-providers/${googleProviderB}`, {
            method:'PUT', write:true, body:{ expectedVersion:0, name:'Workspace B', clientId:'google-b',
              issuer:'https://accounts.google.com', domainRestriction:'', defaultRole:'estudiante', enabled:false,
              clientSecret:{ action:'preserve' }, providerKind:'GOOGLE_WORKSPACE', claimsPolicy:googlePolicy }
          });
          assert.equal(createGoogle.response.status, 200, JSON.stringify(createGoogle.body));
          assert.equal(createGoogle.body.provider.providerKind, 'GOOGLE_WORKSPACE');
          assert.deepEqual(createGoogle.body.provider.claimsPolicy, googlePolicy);
          assert.equal(JSON.stringify(createGoogle.body).includes('client_secret'), false);

          const [readA, readB] = await Promise.all([platformCall(authPathA), platformCall(authPathB)]);
          assert.equal(readA.response.status, 200);
          assert.equal(readB.response.status, 200);
          assert.deepEqual(readA.body.providers.find(item => item.id === entraProviderA).claimsPolicy, entraPolicy);
          assert.equal(readA.body.providers.some(item => item.id === googleProviderB), false);
          assert.deepEqual(readB.body.providers.find(item => item.id === googleProviderB).claimsPolicy, googlePolicy);
          assert.equal(readB.body.providers.some(item => item.id === entraProviderA), false);
          assert.deepEqual(readA.body.policy.pocAccess, { enabled:false, startsAt:null, endsAt:null, channels:[], allowInstitutionalHandoff:false });
          assert.deepEqual(readB.body.policy.pocAccess, initial.body.policy.pocAccess);

          const stale = await platformCall(`/api/v1/platform/tenants/${tenantA}/auth-providers/${entraProviderA}`, {
            method:'PUT', write:true, body:{ expectedVersion:0, name:'stale', clientId:'stale',
              issuer:'https://login.microsoftonline.com/common/v2.0', domainRestriction:'', defaultRole:'estudiante', enabled:false,
              clientSecret:{ action:'preserve' }, providerKind:'ENTRA', claimsPolicy:entraPolicy }
          });
          assert.equal(stale.response.status, 409, JSON.stringify(stale.body));
          const unchangedA = await platformCall(authPathA);
          assert.deepEqual(unchangedA.body.providers.find(item => item.id === entraProviderA).claimsPolicy, entraPolicy,
            'CAS obsoleto no sobrescribe la política anterior');
          assert.deepEqual(unchangedA.body.policy.pocAccess, readA.body.policy.pocAccess);

          await assert.rejects(ownerPool.query(`UPDATE auth_providers SET provider_kind='ENTRA',
            claims_policy='{"providerKind":"ENTRA","allowedDirectoryIds":[],"jitMode":"DISABLED"}'::jsonb
            WHERE tenant_id=$1 AND id=$2`, [tenantA, entraProviderA]),
            error => error.code==='23514' && error.constraint==='auth_providers_claims_policy_shape_check',
            'la restricción SQL rechaza allowlists de directorio vacías aunque se omita el contrato HTTP');
        });
        const pilotPolicyPath = `/api/v1/platform/tenants/${tenantB}/auth-policy`;
        const blockedOtp = await platformCall(pilotPolicyPath, {
          method:'PATCH', write:true, body:{ expectedVersion:1, pocAccess:{ enabled:true,
            startsAt:new Date(now - 60_000).toISOString(), endsAt:new Date(now + 24*60*60_000).toISOString(),
            channels:['EMAIL_OTP'], allowInstitutionalHandoff:false } }
        });
        assert.equal(blockedOtp.response.status, 409);
        assert.equal(blockedOtp.body.title, 'AUTH_EMAIL_DELIVERY_NOT_READY');
        const blockedLink = await platformCall(pilotPolicyPath, {
          method:'PATCH', write:true, body:{ expectedVersion:1, pocAccess:{ enabled:true,
            startsAt:new Date(now - 60_000).toISOString(), endsAt:new Date(now + 24*60*60_000).toISOString(),
            channels:['EMAIL_LINK'], allowInstitutionalHandoff:false } }
        });
        assert.equal(blockedLink.response.status, 409);
        assert.equal(blockedLink.body.title, 'AUTH_EMAIL_DELIVERY_NOT_READY');
        const afterRejectedPilotActivation = await platformCall(authPathB);
        assert.equal(afterRejectedPilotActivation.body.policy.version, 1, 'rechazos R60 no llaman a persistencia ni incrementan la versión');
        assert.deepEqual(afterRejectedPilotActivation.body.policy.pocAccess, initial.body.policy.pocAccess);
        const acl = await ownerPool.query(`SELECT
          has_table_privilege('app_rw',format('%I.tenant_auth_policies',$1::text),'SELECT') AS app_can_read,
          has_table_privilege('app_rw',format('%I.tenant_auth_policies',$1::text),'INSERT') AS app_can_insert,
          has_table_privilege('app_rw',format('%I.tenant_auth_policies',$1::text),'UPDATE') AS app_can_update`,[platformSchemaName]);
        assert.deepEqual(acl.rows[0],{app_can_read:false,app_can_insert:false,app_can_update:false},
          'el runtime institucional no recibe DML/SELECT directo de la política global');
        const capability = await ownerPool.query(`SELECT
          NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_cannot_execute,
          has_function_privilege('platform_rw',p.oid,'EXECUTE') AS platform_can_execute
          FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
          WHERE n.nspname=$1 AND p.proname='platform_update_tenant_poc_access_policy'`,[platformSchemaName]);
        assert.equal(capability.rowCount,1);
        assert.deepEqual(capability.rows[0],{public_cannot_execute:true,platform_can_execute:true},
          'la capability nueva está limitada al rol global de plataforma');
        await assert.rejects(ownerPool.query(`INSERT INTO auth_sessions
          (id,tenant_id,user_id,refresh_token_hash,expires_at,created_at,auth_method,auth_policy_version,auth_provider_id)
          VALUES($1,$2,$3,$4,$5,$6,'POC_ACCESS',1,NULL)`,
          [`ap09-incomplete-poc-${suffix}`,tenantB,adminB,`ap09-incomplete-poc-hash-${suffix}`,now+60_000,now]),
          error => error.code==='23514' && error.constraint==='auth_sessions_poc_access_provenance_check',
          'POC_ACCESS requiere canal probado, revisión PoC y límite absoluto');
        const pilotOnly = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:1, pocAccess:{ enabled:false,
            startsAt:null, endsAt:null, channels:[], allowInstitutionalHandoff:false } }
        });
        assert.equal(pilotOnly.response.status, 200,JSON.stringify(pilotOnly.body));
        const unchangedPolicy = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-settings`);
        assert.equal(unchangedPolicy.body.policy.version, 1, 'un PATCH idéntico es idempotente y no incrementa revisión');
        assert.deepEqual(unchangedPolicy.body.policy.pocAccess, initial.body.policy.pocAccess);
        const corsPreflight = await fetch(`http://127.0.0.1:${platformServer.address().port}/api/v1/platform/tenants/${tenantB}/auth-providers/${providerB}`, {
          method:'OPTIONS', headers:{ origin:'http://localhost:3000', 'access-control-request-method':'PUT', 'access-control-request-headers':'content-type,x-platform-csrf' }
        });
        assert.equal(corsPreflight.status, 204);
        assert.equal(corsPreflight.headers.get('access-control-allow-origin'), 'http://localhost:3000');
        assert.match(corsPreflight.headers.get('access-control-allow-methods') || '', /PUT/);

        const providerUpdate = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-providers/${providerB}`, {
          method:'PUT', write:true, body:{ expectedVersion:1, name:'IdP global validado', clientId:'ap09-client', issuer:idpInfo.url,
            domainRestriction:'example.test', defaultRole:'docente', enabled:true, clientSecret:{ action:'replace', secret:'ap09-client-secret' } }
        });
        assert.equal(providerUpdate.response.status, 200, JSON.stringify(providerUpdate.body));
        assert.equal(providerUpdate.body.provider.version, 2);
        assert.equal(providerUpdate.body.provider.credentialConfigured, true);
        assert.equal(providerUpdate.body.provider.validationStatus, 'NOT_VALIDATED');
        assert.equal(JSON.stringify(providerUpdate.body).includes('ap09-client-secret'), false);
        const { validateOidcProviderMetadata } = await import('../dist/security/oidc.js');
        try { await validateOidcProviderMetadata(idpInfo.url, 'ap09-client'); }
        catch (error) { assert.fail(`El IdP loopback debe publicar metadata verificable: ${error.code} ${error.cause?.message || error.message}`); }
        const { decrypt } = await import('../dist/security/crypto.js');
        const storedCredential = (await ownerPool.query('SELECT client_secret_encrypted FROM auth_providers WHERE tenant_id=$1 AND id=$2', [tenantB,providerB])).rows[0].client_secret_encrypted;
        assert.equal(decrypt(storedCredential), 'ap09-client-secret', 'el cifrado global conserva compatibilidad con el login institucional');
        const providerValidation = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-providers/${providerB}/validate`, {
          method:'POST', write:true, body:{ expectedVersion:2, idempotencyKey:`ap09-05-${suffix}-validation-key` }
        });
        assert.equal(providerValidation.response.status, 200, JSON.stringify(providerValidation.body));
        assert.equal(providerValidation.body.status, 'VALID', JSON.stringify(providerValidation.body));
        assert.ok(providerValidation.body.checks.some(check => check.code === 'OIDC_DISCOVERY_METADATA' && check.status === 'PASS'));
        assert.equal(JSON.stringify(providerValidation.body).includes('ap09-client-secret'), false);
        const staleProvider = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-providers/${providerB}`, {
          method:'PUT', write:true, body:{ expectedVersion:1, name:'Stale', clientId:'stale', issuer:idpInfo.url,
            domainRestriction:'', defaultRole:'estudiante', enabled:false, clientSecret:{ action:'preserve' } }
        });
        assert.equal(staleProvider.response.status, 409);
        assert.equal(staleProvider.body.title, 'AUTH_PROVIDER_VERSION_CONFLICT');

        const badId = await (await import('supertest')).default(app).post('/api/v1/auth/local/login')
          .send({ tenantId:`missing_${suffix}`, email:emailA, password });
        assert.equal(badId.status, 404, 'un identificador institucional inválido no cae en DEFAULT_TENANT_ID');
        assert.equal(badId.body.code, 'TENANT_NOT_FOUND');

        const loginA = await (await import('supertest')).default(app).post('/api/v1/auth/local/login')
          .send({ tenantId:tenantA, email:emailA, password });
        assert.equal(loginA.status, 200, JSON.stringify(loginA.body));
        const loginB = await (await import('supertest')).default(app).post('/api/v1/auth/local/login')
          .send({ tenantId:tenantB, email:emailB, password });
        assert.equal(loginB.status, 200, JSON.stringify(loginB.body));
        const legacyProviderAlias = await (await import('supertest')).default(app).put(`/api/v1/settings/auth-providers/${providerB}`)
          .set('Authorization', `Bearer ${loginB.body.token}`).send({ name:'legacy', clientId:'legacy', issuer:'https://identity.example.test/tenant' });
        assert.equal(legacyProviderAlias.status, 403, 'el administrador institucional no escribe el proveedor por el alias antiguo');

        const enableOidc = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:1, mode:'LOCAL_AND_OIDC', providerId:providerB }
        });
        assert.equal(enableOidc.response.status, 200, JSON.stringify(enableOidc.body));
        assert.equal(enableOidc.body.policy.version, 2);
        assert.deepEqual(enableOidc.body.policy.pocAccess, initial.body.policy.pocAccess, 'PATCH SSO conserva la expansión disabled');
        assert.equal(enableOidc.body.revokedSessions, 0);
        const stalePolicy = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:1, mode:'LOCAL' }
        });
        assert.equal(stalePolicy.response.status, 409);

        const blockedLockout = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:2, mode:'OIDC', providerId:providerB }
        });
        assert.equal(blockedLockout.response.status, 409);
        assert.equal(blockedLockout.body.title, 'OIDC_ADMIN_LOGIN_REQUIRED');
        assert.equal((await (await platformCall(authPathB)).body.policy.mode), 'LOCAL_AND_OIDC');

        const oidcStart = await (await import('supertest')).default(app).get(`/api/v1/auth/oidc/start?tenantId=${tenantB}`);
        assert.equal(oidcStart.status, 200, JSON.stringify(oidcStart.body));
        const flowCookie = oidcStart.headers['set-cookie'].find(value => value.startsWith('oidc_flow=')).split(';')[0];
        const stateData = JSON.parse(decodeURIComponent(flowCookie.slice('oidc_flow='.length)));
        assert.equal(stateData.tenantId, tenantB);
        const expectedNonce = new URL(oidcStart.body.authUrl).searchParams.get('nonce');
        oidcIdp.setNonce(expectedNonce);
        oidcIdp.setClaims({ sub:`sub_admin_${suffix}`, iss:idpInfo.url, aud:'ap09-client', nonce:expectedNonce,
          email:emailB, email_verified:true, name:'Admin B' });
        const oidcLogin = await (await import('supertest')).default(app).post('/api/v1/auth/oidc/callback')
          .set('Cookie', flowCookie).send({ state:stateData.state, code:'ap09-local-test-code' });
        assert.equal(oidcLogin.status, 200, JSON.stringify(oidcLogin.body));
        const oidcSession = (await ownerPool.query(`SELECT id,auth_method,auth_policy_version,auth_provider_id,revoked
          FROM auth_sessions WHERE tenant_id=$1 AND user_id=$2 AND auth_method='OIDC' ORDER BY created_at DESC LIMIT 1`, [tenantB, adminB])).rows[0];
        assert.equal(oidcSession.auth_method, 'OIDC');
        assert.equal(oidcSession.auth_policy_version, 2);
        assert.equal(oidcSession.auth_provider_id, providerB);
        await assert.rejects(ownerPool.query(`INSERT INTO auth_sessions
          (id,tenant_id,user_id,refresh_token_hash,expires_at,created_at,auth_method,auth_policy_version,auth_provider_id)
          VALUES($1,$2,$3,$4,$5,$5,'OIDC',2,$6)`,
          [`ap09-cross-provider-${suffix}`, tenantA, adminA, `ap09-cross-provider-hash-${suffix}`, now + 60_000, providerB]),
        error => error.code === '23503' && error.constraint === 'auth_sessions_auth_provider_fk',
        'la base impide ligar una sesión de A a un proveedor de B');

        const oidcOnly = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:2, mode:'OIDC', providerId:providerB }
        });
        assert.equal(oidcOnly.response.status, 200, JSON.stringify(oidcOnly.body));
        assert.equal(oidcOnly.body.policy.version, 3);
        assert.equal(oidcOnly.body.revokedSessions, 1, 'desactiva el refresh de la sesión local anterior');

        const request = (await import('supertest')).default;
        const localAccessAfterChange = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${loginB.body.token}`);
        assert.equal(localAccessAfterChange.status, 401, 'el token/sesión LOCAL anterior no elude el modo OIDC');
        const localRefreshAfterChange = await request(app).post('/api/v1/auth/refresh')
          .send({ tenantId:tenantB, refreshToken:loginB.body.refreshToken });
        assert.equal(localRefreshAfterChange.status, 401);
        const oidcAccess = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${oidcLogin.body.token}`);
        assert.equal(oidcAccess.status, 200, JSON.stringify(oidcAccess.body));
        const tenantAAccess = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${loginA.body.token}`);
        assert.equal(tenantAAccess.status, 200, 'la política de B no afecta la sesión de A');

        const legacyToken = await signAccessToken({ sub:adminA, tid:tenantA, role:'admin', email:emailA });
        const legacyAccess = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${legacyToken}`);
        assert.equal(legacyAccess.status, 401, 'un JWT sin sid no evita verificar el método en la política vigente');

        const localRecovery = await platformCall(`/api/v1/platform/tenants/${tenantB}/auth-policy`, {
          method:'PATCH', write:true, body:{ expectedVersion:3, mode:'LOCAL' }
        });
        assert.equal(localRecovery.response.status, 200, JSON.stringify(localRecovery.body));
        assert.equal(localRecovery.body.revokedSessions, 1, 'revoca el OIDC anterior al volver a LOCAL');
        const newLocalLogin = await request(app).post('/api/v1/auth/local/login').send({ tenantId:tenantB, email:emailB, password });
        assert.equal(newLocalLogin.status, 200, JSON.stringify(newLocalLogin.body));
        const newLocalAccess = await request(app).get('/api/v1/auth/me').set('Authorization', `Bearer ${newLocalLogin.body.token}`);
        assert.equal(newLocalAccess.status, 200);

        const globalAfterTenantChange = await platformCall(authPathB);
        assert.equal(globalAfterTenantChange.response.status, 200, 'la sesión global no está ligada a la política de acceso del tenant');
        assert.equal(globalAfterTenantChange.body.policy.mode, 'LOCAL');
        const invalidOidcTenant = await request(app).get(`/api/v1/auth/oidc/start?tenantId=missing_${suffix}`);
        assert.equal(invalidOidcTenant.status, 404, 'tenantId OIDC explícito inválido no cae al slug Andina');

        await t.test('PA14-T05: superadministrador habilita EMAIL_LINK sólo con entrega lista y sin alterar otro tenant', async () => {
          const beforeB = await platformCall(authPathB);
          const beforeA = await platformCall(`/api/v1/platform/tenants/${tenantA}/auth-settings`);
          assert.equal(beforeB.response.status, 200);
          assert.equal(beforeA.response.status, 200);
          assert.deepEqual(beforeB.body.policy.pocAccess.channels, []);
          assert.deepEqual(beforeA.body.policy.pocAccess.channels, []);
          process.env.AUTH_MAIL_READY = 'true';
          const enabled = await platformCall(pilotPolicyPath, {
            method:'PATCH', write:true, body:{ expectedVersion:beforeB.body.policy.version,
              pocAccess:{ enabled:true, startsAt:new Date(now - 60_000).toISOString(),
                endsAt:new Date(now + 24*60*60_000).toISOString(), channels:['EMAIL_LINK'], allowInstitutionalHandoff:false } }
          });
          assert.equal(enabled.response.status, 200, JSON.stringify(enabled.body));
          assert.deepEqual(enabled.body.policy.pocAccess.channels, ['EMAIL_LINK']);
          const afterA = await platformCall(`/api/v1/platform/tenants/${tenantA}/auth-settings`);
          assert.deepEqual(afterA.body.policy.pocAccess, beforeA.body.policy.pocAccess,
            'la configuración de EMAIL_LINK para B no cambia el tenant A');
        });
      } finally {
        await new Promise(resolve => platformServer.close(resolve));
        await oidcIdp.close();
      }
    });
  });
  if (apiPool) await apiPool.closeDbPool();
  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
