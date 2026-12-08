import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { withTestDb } from './helpers/db.js';
import { withPlatformRuntimeRole } from './helpers/platform-role.js';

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

test('PA07-T02 (regresión PA02-T01): política piloto conserva CAS compartido y revocación selectiva', async () => {
  const originalAppKek = process.env.APP_KEK;
  const originalAuthMailReady = process.env.AUTH_MAIL_READY;
  process.env.APP_KEK = 'PA02 deterministic disposable fixture encryption key 2026';
  process.env.AUTH_MAIL_READY = 'true'; // Capability stub only; no SMTP worker or delivery is started.
  try {
    await withTestDb(async (ownerPool, { schemaName, platformSchemaName, testUrl }) => {
    await withPlatformRuntimeRole(testUrl, platformSchemaName, async ({ pool: platformPool, connectionString }) => {
      const [{ loadPlatformConfig }, { createPlatformApp }, { bootstrapPlatformAdmin }, { encrypt }] = await Promise.all([
        import('../dist/config/platform-config.js'), import('../dist/platform-app.js'),
        import('../dist/security/platform-bootstrap.service.js'), import('../dist/security/crypto.js')
      ]);
      const suffix = crypto.randomBytes(5).toString('hex');
      const tenantA = `pa02a_${suffix}`;
      const tenantB = `pa02b_${suffix}`;
      const userA = `pa02ua_${suffix}`;
      const userB = `pa02ub_${suffix}`;
      const providerA = `pa02pra_${suffix}`;
      const providerB = `pa02prb_${suffix}`;
      const now = Date.now();
      const startsAt = new Date(now - 60_000).toISOString();
      const endsAt = new Date(now + 60 * 60_000).toISOString();
      const secretCiphertext = encrypt(`fixture-${suffix}-provider-secret`);
      const account = { username:`pa02-platform-${suffix}`, password:`PA02-${suffix}-platform-password!` };
      const origin = 'http://127.0.0.1:44391';
      const config = loadPlatformConfig({ NODE_ENV:'test', APP_KEK:process.env.APP_KEK,
        PLATFORM_DATABASE_URL:connectionString, PLATFORM_JWT_SECRET:crypto.randomBytes(40).toString('hex'),
        PLATFORM_CONTROL_SCHEMA:platformSchemaName, PLATFORM_ALLOWED_ORIGINS:`${origin},http://localhost:3000`,
        PLATFORM_COOKIE_SECURE:'false' });
      await bootstrapPlatformAdmin(platformPool, platformSchemaName, { action:'create', ...account });

      await ownerPool.query(`INSERT INTO tenants(id,slug,name,domain,status,created_at,updated_at)
        VALUES($1,$1,'Tenant política PoC A','','ACTIVE',$3,$3),($2,$2,'Tenant política PoC B','','ACTIVE',$3,$3)`, [tenantA,tenantB,now]);
      await ownerPool.query(`INSERT INTO users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES($1,$2,$3,'Docente PoC A','docente','local','ACTIVE',$5),
              ($4,$6,$7,'Estudiante PoC B','estudiante','local','ACTIVE',$5)`,
        [userA,tenantA,`docente-${suffix}@example.test`,userB,now,tenantB,`estudiante-${suffix}@example.test`]);
      await ownerPool.query(`INSERT INTO auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,
          issuer_url,domain_restriction,default_role,created_at,updated_at,config_version,validation_status,validated_at)
        VALUES($1,$2,'Proveedor fixture A','OIDC',TRUE,FALSE,'pa02-client-a',$4,'https://a.example.test/issuer','example.test','docente',$3,$3,1,'VALID',$3),
              ($5,$6,'Proveedor fixture B','OIDC',TRUE,FALSE,'pa02-client-b',$4,'https://b.example.test/issuer','example.test','estudiante',$3,$3,1,'VALID',$3)`,
        [providerA,tenantA,now,secretCiphertext,providerB,tenantB]);

      const app = createPlatformApp(platformPool, config);
      const server = await new Promise(resolve => { const value=app.listen(0,'127.0.0.1',()=>resolve(value)); });
      const jar = new Map();
      async function call(route, { method='GET', body, write=false, cookies=jar } = {}) {
        const headers = new Headers({ origin, ...(body === undefined ? {} : { 'content-type':'application/json' }) });
        if (cookies.size) headers.set('cookie',cookieHeader(cookies));
        if (write && cookies.has('platform_csrf')) headers.set('x-platform-csrf',cookies.get('platform_csrf'));
        const response=await fetch(`http://127.0.0.1:${server.address().port}${route}`,{
          method,headers,body:body===undefined?undefined:JSON.stringify(body)
        });
        captureCookies(response.headers,cookies);
        return {response,body:await response.json().catch(()=>null)};
      }
      const pathA=`/api/v1/platform/tenants/${tenantA}/auth-settings`;
      const pathB=`/api/v1/platform/tenants/${tenantB}/auth-settings`;
      const policyA=`/api/v1/platform/tenants/${tenantA}/auth-policy`;
      const policyB=`/api/v1/platform/tenants/${tenantB}/auth-policy`;

      try {
        const login=await call('/api/v1/platform/auth/login',{method:'POST',body:account});
        assert.equal(login.response.status,200,JSON.stringify(login.body));
        const beforeA=await call(pathA);
        const beforeB=await call(pathB);
        assert.equal(beforeA.response.status,200,JSON.stringify(beforeA.body));
        assert.equal(beforeB.response.status,200,JSON.stringify(beforeB.body));
        assert.equal(beforeA.body.policy.version,1);
        assert.equal(beforeB.body.policy.version,1);
        assert.deepEqual(beforeA.body.policy.pocAccess,{enabled:false,startsAt:null,endsAt:null,channels:[],allowInstitutionalHandoff:false});

        const accessA={enabled:true,startsAt,endsAt,channels:['EMAIL_OTP'],allowInstitutionalHandoff:false};
        const accessB={enabled:true,startsAt,endsAt,channels:['EMAIL_LINK'],allowInstitutionalHandoff:false};
        const enabledA=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:1,pocAccess:accessA}});
        const enabledB=await call(policyB,{method:'PATCH',write:true,body:{expectedVersion:1,pocAccess:accessB}});
        assert.equal(enabledA.response.status,200,JSON.stringify(enabledA.body));
        assert.equal(enabledB.response.status,200,JSON.stringify(enabledB.body));
        assert.equal(enabledA.body.policy.version,2);
        assert.deepEqual(enabledA.body.policy.pocAccess,accessA);
        assert.deepEqual((await call(pathB)).body.policy.pocAccess,accessB,'la política B conserva configuración independiente');

        const invalid=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:2,pocAccess:{...accessA,channels:['UNAPPROVED']}}});
        assert.equal(invalid.response.status,400,JSON.stringify(invalid.body));
        assert.equal(invalid.body.title,'INVALID_REQUEST','el schema existente rechaza canales desconocidos antes de la capability SQL');
        const mixed=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:2,mode:'LOCAL',pocAccess:accessA}});
        assert.equal(mixed.response.status,400,JSON.stringify(mixed.body));
        const stale=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:1,pocAccess:accessA}});
        assert.equal(stale.response.status,409,JSON.stringify(stale.body));

        const sessionA=`pa02ses_a_${suffix}`;
        const sessionB=`pa02ses_b_${suffix}`;
        const refreshA=`pa02-refresh-a-${suffix}`;
        const refreshB=`pa02-refresh-b-${suffix}`;
        await ownerPool.query(`INSERT INTO auth_sessions
          (id,tenant_id,user_id,refresh_token_hash,expires_at,created_at,auth_method,auth_policy_version,auth_provider_id,
           proof_channel,poc_policy_version,absolute_expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'POC_ACCESS',2,NULL,'EMAIL_OTP',2,$7),
                ($8,$9,$10,$11,$5,$6,'POC_ACCESS',2,NULL,'EMAIL_LINK',2,$7)`,
          [sessionA,tenantA,userA,refreshA,now+30*60_000,now,now+60*60_000,sessionB,tenantB,userB,refreshB]);

        const savedSecret=(await ownerPool.query('SELECT client_secret_encrypted FROM auth_providers WHERE tenant_id=$1 AND id=$2',[tenantA,providerA])).rows[0].client_secret_encrypted;
        const sso=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:2,mode:'LOCAL_AND_OIDC',providerId:providerA}});
        assert.equal(sso.response.status,200,JSON.stringify(sso.body));
        assert.equal(sso.body.policy.version,3);
        assert.equal(sso.body.revokedSessions,0,'el PATCH SSO no revoca sesiones piloto compatibles');
        assert.deepEqual(sso.body.policy.pocAccess,accessA);
        const versions=(await ownerPool.query(`SELECT tenant_id,poc_access_version FROM ${platformSchemaName}.tenant_auth_policies
          WHERE tenant_id=ANY($1::text[]) ORDER BY tenant_id`,[[tenantA,tenantB]])).rows;
        assert.deepEqual(versions.map(row=>Number(row.poc_access_version)),[2,2]);
        const kept=(await ownerPool.query('SELECT id,revoked FROM auth_sessions WHERE id=ANY($1::text[]) ORDER BY id',[[sessionA,sessionB]])).rows;
        assert.deepEqual(kept.map(row=>row.revoked),[false,false]);
        assert.equal((await ownerPool.query('SELECT client_secret_encrypted FROM auth_providers WHERE tenant_id=$1 AND id=$2',[tenantA,providerA])).rows[0].client_secret_encrypted,savedSecret,
          'PATCH de política no muta credenciales OIDC');

        const localSession=`pa07local_${suffix}`;
        const oidcSession=`pa07oidc_${suffix}`;
        await ownerPool.query(`INSERT INTO auth_sessions
          (id,tenant_id,user_id,refresh_token_hash,expires_at,created_at,auth_method,auth_policy_version,auth_provider_id,
           proof_channel,poc_policy_version,absolute_expires_at)
          VALUES($1,$2,$3,$4,$5,$6,'LOCAL',3,NULL,NULL,NULL,NULL),
                ($7,$2,$3,$8,$5,$6,'OIDC',3,$9,NULL,NULL,NULL)`,
          [localSession,tenantA,userA,`pa07-local-${suffix}`,now+30*60_000,now,oidcSession,`pa07-oidc-${suffix}`,providerA]);
        const stalePocAfterSso=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:2,pocAccess:{enabled:false,startsAt:null,endsAt:null,channels:[],allowInstitutionalHandoff:false}}});
        assert.equal(stalePocAfterSso.response.status,409,'una edición PoC obsoleta ve el cambio SSO mediante el CAS compartido');

        const disabledA=await call(policyA,{method:'PATCH',write:true,body:{expectedVersion:3,pocAccess:{enabled:false,startsAt:null,endsAt:null,channels:[],allowInstitutionalHandoff:false}}});
        assert.equal(disabledA.response.status,200,JSON.stringify(disabledA.body));
        assert.equal(disabledA.body.policy.version,4);
        assert.equal(disabledA.body.revokedSessions,1);
        const afterDisable=(await ownerPool.query('SELECT id,tenant_id,auth_method,revoked FROM auth_sessions WHERE id=ANY($1::text[]) ORDER BY id',[[sessionA,sessionB,localSession,oidcSession]])).rows;
        assert.equal(afterDisable.find(row=>row.id===sessionA).revoked,true);
        assert.equal(afterDisable.find(row=>row.id===sessionB).revoked,false,'la política de A no revoca la sesión de B');
        assert.equal(afterDisable.find(row=>row.id===localSession).revoked,false,'desactivar PoC conserva sesiones LOCAL del tenant A');
        assert.equal(afterDisable.find(row=>row.id===oidcSession).revoked,false,'desactivar PoC conserva sesiones OIDC del tenant A');
        const afterB=await call(pathB);
        assert.equal(afterB.body.policy.version,2);
        assert.deepEqual(afterB.body.policy.pocAccess,accessB);

        const noPlatformCookie=await call(pathA,{cookies:new Map()});
        assert.equal(noPlatformCookie.response.status,401,'la consola exige una sesión de administrador global');
      } finally {
        await new Promise(resolve=>server.close(resolve));
      }
    });
    });
  } finally {
    if (originalAppKek === undefined) delete process.env.APP_KEK;
    else process.env.APP_KEK = originalAppKek;
    if (originalAuthMailReady === undefined) delete process.env.AUTH_MAIL_READY;
    else process.env.AUTH_MAIL_READY = originalAuthMailReady;
  }
});
