import test from 'node:test';
import assert from 'node:assert/strict';
import * as jose from 'jose';
import {
  signAccessToken,
  verifyAccessToken,
  setAuthCookies,
  clearAuthCookies,
  extractAccessToken,
  exportKeyringJson,
  loadKeyringFromJson,
  generateKeyEntry,
  addKeyToKeyring,
  retireKey,
  revokeKey,
  resetKeyring,
  setRotationGracePeriodMs,
  DEFAULT_ROTATION_GRACE_PERIOD_MS
} from '../dist/security/tokens.js';
import {
  createSession,
  rotateSession,
  revokeFamily,
  revokeSession,
  revokeSessionByToken,
  revokeUserSessions
} from '../dist/security/sessions.js';
import { withTestDb } from './helpers/db.js';
import { withTenant } from '../dist/db/tenant-context.js';

test('T035 / S11 - tokens.ts: firma y verificación de JWT EdDSA válido', async () => {
  const token = await signAccessToken({
    sub: 'usr_123',
    tid: 'tnt_abc',
    role: 'TEACHER',
    email: 'docente@test.edu'
  });

  assert.ok(typeof token === 'string' && token.split('.').length === 3);

  const verified = await verifyAccessToken(token);
  assert.equal(verified.sub, 'usr_123');
  assert.equal(verified.tid, 'tnt_abc');
  assert.equal(verified.role, 'TEACHER');
  assert.equal(verified.email, 'docente@test.edu');
  assert.equal(verified.iss, 'agente-tt');
  assert.equal(verified.aud, 'plataforma-pedagogica');
});

test('T035 / S11 - tokens.ts: rechazo de token manipulado', async () => {
  const validToken = await signAccessToken({ sub: 'usr_1', tid: 'tnt_1', role: 'STUDENT' });
  const parts = validToken.split('.');
  // Modificar payload
  const tamperedPayload = Buffer.from(JSON.stringify({ sub: 'usr_hacker', tid: 'tnt_1' })).toString('base64url');
  const tamperedToken = `${parts[0]}.${tamperedPayload}.${parts[2]}`;

  await assert.rejects(
    async () => verifyAccessToken(tamperedToken),
    (err) => {
      assert.ok(err.message.includes('TOKEN_INVALID'));
      return true;
    }
  );
});

test('T035 / S11 - tokens.ts: rechazo de token con alg=none', async () => {
  const header = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    sub: 'usr_fake',
    tid: 'tnt_fake',
    iss: 'agente-tt',
    aud: 'plataforma-pedagogica',
    exp: Math.floor(Date.now() / 1000) + 900
  })).toString('base64url');
  const noneToken = `${header}.${payload}.`;

  await assert.rejects(
    async () => verifyAccessToken(noneToken),
    (err) => {
      assert.ok(err.message.includes('TOKEN_INVALID') || err.message.includes('TOKEN_ALGORITHM_INVALID'));
      return true;
    }
  );
});

test('T035 / S11 - tokens.ts: rechazo de aud / iss incorrecto', async () => {
  const keyPair = await jose.generateKeyPair('EdDSA', { crv: 'Ed25519' });
  const badAudToken = await new jose.SignJWT({ tid: 'tnt_1', role: 'STUDENT' })
    .setProtectedHeader({ alg: 'EdDSA', kid: 'k1', typ: 'JWT' })
    .setSubject('usr_1')
    .setIssuer('agente-tt')
    .setAudience('wrong-aud')
    .setIssuedAt()
    .setExpirationTime('15m')
    .sign(keyPair.privateKey);

  await assert.rejects(
    async () => verifyAccessToken(badAudToken, keyPair.publicKey),
    (err) => {
      assert.ok(err.message.includes('TOKEN_INVALID'));
      return true;
    }
  );
});

test('T035 / S11 - tokens.ts: helpers de cookies y extracción de token', () => {
  const cookiesSet = {};
  const mockRes = {
    cookie: (name, val, opts) => { cookiesSet[name] = { val, opts }; },
    clearCookie: (name, opts) => { delete cookiesSet[name]; }
  };

  setAuthCookies(mockRes, { accessToken: 'at_123', refreshToken: 'rt_456', tenantId: 'tnt_cookie', isProduction: false });
  assert.equal(cookiesSet['at'].val, 'at_123');
  assert.equal(cookiesSet['rt'].val, 'rt_456');
  assert.equal(cookiesSet['th'].val, 'tnt_cookie');
  assert.equal(cookiesSet['th'].opts.httpOnly, true);
  assert.equal(cookiesSet['th'].opts.sameSite, 'lax');

  const pocCookies = {};
  const mockPocRes = {
    cookie: (name, val, opts) => { pocCookies[name] = { val, opts }; },
    clearCookie: (name, opts) => { delete pocCookies[name]; }
  };
  const absoluteExpiresAt = Date.now() + 60 * 60 * 1000;
  setAuthCookies(mockPocRes, {
    accessToken: 'at_poc', refreshToken: 'rt_poc', tenantId: 'tnt_poc',
    absoluteExpiresAt, isProduction: false
  });
  assert.ok(pocCookies.rt.opts.maxAge <= 60 * 60 * 1000);
  assert.ok(pocCookies.at.opts.maxAge <= pocCookies.rt.opts.maxAge);
  assert.equal(pocCookies.th.val, 'tnt_poc');
  clearAuthCookies(mockPocRes, { isProduction: false });
  assert.equal('th' in pocCookies, false);

  // En producción debe usar prefijo __Host-
  const prodCookies = {};
  const mockResProd = {
    cookie: (name, val, opts) => { prodCookies[name] = { val, opts }; },
    clearCookie: (name, opts) => { delete prodCookies[name]; }
  };
  setAuthCookies(mockResProd, { accessToken: 'at_prod', refreshToken: 'rt_prod', tenantId: 'tnt_prod', isProduction: true });
  assert.equal(prodCookies['__Host-at'].val, 'at_prod');
  assert.equal(prodCookies['__Host-at'].opts.secure, true);
  assert.equal(prodCookies['__Host-th'].val, 'tnt_prod');
  assert.equal(prodCookies['__Host-th'].opts.httpOnly, true);
  assert.equal(prodCookies['__Host-th'].opts.secure, true);

  // Extracción
  const mockReqHeader = { headers: { authorization: 'Bearer token_from_header' } };
  assert.equal(extractAccessToken(mockReqHeader), 'token_from_header');

  const mockReqCookie = { headers: {}, cookies: { at: 'token_from_cookie' } };
  assert.equal(extractAccessToken(mockReqCookie), 'token_from_cookie');
});

test('S11 - tokens.ts: persistencia de Keyring e interoperabilidad tras reinicio / múltiples procesos', async () => {
  resetKeyring();

  // Generar un keyring con clave activa inicial
  const key1 = await generateKeyEntry('k_process_shared_1', 'active');
  addKeyToKeyring(key1);

  // Proceso 1 firma el token
  const tokenP1 = await signAccessToken({
    sub: 'usr_p1',
    tid: 'tnt_shared',
    role: 'docente'
  });

  // Exportar el keyring serializado (como persistencia en DB, disco o env)
  const exportedKeyringJson = exportKeyringJson(true);

  // Simular reinicio / Proceso 2 cargando el mismo keyring
  resetKeyring();
  await loadKeyringFromJson(exportedKeyringJson);

  // Proceso 2 verifica el token de forma totalmente exitosa
  const verifiedP2 = await verifyAccessToken(tokenP1);
  assert.equal(verifiedP2.sub, 'usr_p1');
  assert.equal(verifiedP2.tid, 'tnt_shared');
  assert.equal(verifiedP2.role, 'docente');

  // Proceso 2 firma un nuevo token y puede ser verificado
  const tokenP2 = await signAccessToken({
    sub: 'usr_p2',
    tid: 'tnt_shared',
    role: 'estudiante'
  });
  const verifiedSelf = await verifyAccessToken(tokenP2);
  assert.equal(verifiedSelf.sub, 'usr_p2');
});

test('S11 - tokens.ts: rotación de claves y ventana de gracia', async () => {
  resetKeyring();

  // 1. Clave inicial activa
  const oldKey = await generateKeyEntry('k_old_rotate', 'active');
  addKeyToKeyring(oldKey);

  const tokenWithOldKey = await signAccessToken({
    sub: 'usr_rotated',
    tid: 'tnt_rotate',
    role: 'estudiante'
  });

  // 2. Retirar clave vieja y agregar nueva clave activa
  retireKey('k_old_rotate', Date.now());
  const newKey = await generateKeyEntry('k_new_rotate', 'active');
  addKeyToKeyring(newKey);

  // Nuevos tokens son firmados con la nueva clave activa
  const tokenWithNewKey = await signAccessToken({
    sub: 'usr_new',
    tid: 'tnt_rotate',
    role: 'docente'
  });

  const verifiedNew = await verifyAccessToken(tokenWithNewKey);
  assert.equal(verifiedNew.sub, 'usr_new');

  // El token emitido con la clave vieja SIGUE siendo válido dentro de la ventana de gracia
  setRotationGracePeriodMs(1000); // 1 segundo para pruebas
  const verifiedOldWithinGrace = await verifyAccessToken(tokenWithOldKey);
  assert.equal(verifiedOldWithinGrace.sub, 'usr_rotated');

  // 3. Simular que la clave vieja fue retirada hace más del periodo de gracia
  retireKey('k_old_rotate', Date.now() - 5000);

  // El token emitido con la clave retirada debe ser RECHAZADO
  await assert.rejects(
    async () => verifyAccessToken(tokenWithOldKey),
    (err) => {
      assert.ok(err.message.includes('KEY_RETIRED'), `Error esperado KEY_RETIRED, obtenido: ${err.message}`);
      return true;
    }
  );

  // Restaurar gracia por defecto
  setRotationGracePeriodMs(DEFAULT_ROTATION_GRACE_PERIOD_MS);
});

test('S11 - tokens.ts: clave revocada es rechazada de inmediato', async () => {
  resetKeyring();

  const keyToRevoke = await generateKeyEntry('k_compromised', 'active');
  addKeyToKeyring(keyToRevoke);

  const token = await signAccessToken({
    sub: 'usr_revoked_key',
    tid: 'tnt_1',
    role: 'admin'
  });

  // Revocar de inmediato
  revokeKey('k_compromised');

  await assert.rejects(
    async () => verifyAccessToken(token),
    (err) => {
      assert.ok(err.message.includes('KEY_REVOKED'), `Error esperado KEY_REVOKED, obtenido: ${err.message}`);
      return true;
    }
  );
});

test('S11 - sessions.ts: dos refresh concurrentes no generan dos cadenas válidas (atómico)', async () => {
  await withTestDb(async (pool) => {
    const now = Date.now();
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ('tnt_concurrent', 'Tenant Concurrent', 'tnt-concurrent', 'concurrent.test', 'ACTIVE', $1, $1);
    `, [now]);

    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES ('usr_conc_1', 'tnt_concurrent', 'user@concurrent.test', 'User Concurrent', 'STUDENT', 'ACTIVE', $1);
    `, [now]);

    // Crear sesión inicial
    const initial = await createSession(pool, {
      tenantId: 'tnt_concurrent',
      userId: 'usr_conc_1',
      userAgent: 'Agent 1',
      ipAddress: '127.0.0.1'
    });

    // Disparar dos peticiones simultáneas de rotación con exactamente el mismo refresh token
    const results = await Promise.allSettled([
      rotateSession(pool, {
        tenantId: 'tnt_concurrent',
        rawRefreshToken: initial.rawRefreshToken
      }),
      rotateSession(pool, {
        tenantId: 'tnt_concurrent',
        rawRefreshToken: initial.rawRefreshToken
      })
    ]);

    const fulfilled = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');

    // Exactamente 1 debe ganar la rotación atómica
    assert.equal(fulfilled.length, 1, 'Exactamente una rotación debe ser exitosa');
    assert.equal(rejected.length, 1, 'La rotación competidora debe ser rechazada');

    const winnerResult = fulfilled[0].value;
    assert.notEqual(winnerResult.session.id, initial.session.id);
    assert.equal(winnerResult.session.family_id, initial.session.family_id);

    // La competidora debe haber fallado por reutilización o conflicto
    const loserError = rejected[0].reason;
    assert.ok(
      loserError.code === 'TOKEN_REUSE_DETECTED' || loserError.code === 'SESSION_ROTATION_CONFLICT',
      `Fallo esperado de reuso o conflicto, obtenido: ${loserError.code}`
    );

    // Verificar que un intento adicional posterior usando el token viejo es detectado como reuso
    await assert.rejects(
      async () => {
        await rotateSession(pool, {
          tenantId: 'tnt_concurrent',
          rawRefreshToken: initial.rawRefreshToken
        });
      },
      (err) => {
        assert.equal(err.code, 'TOKEN_REUSE_DETECTED');
        return true;
      }
    );
  });
});

test('S11 - sessions.ts: revocación de sesión en logout invalida rotaciones posteriores', async () => {
  await withTestDb(async (pool) => {
    const now = Date.now();
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ('tnt_logout', 'Tenant Logout', 'tnt-logout', 'logout.test', 'ACTIVE', $1, $1);
    `, [now]);

    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES ('usr_logout_1', 'tnt_logout', 'user@logout.test', 'User Logout', 'STUDENT', 'ACTIVE', $1);
    `, [now]);

    const initial = await createSession(pool, {
      tenantId: 'tnt_logout',
      userId: 'usr_logout_1'
    });

    // Ejecutar revocación por token (lo que hace /api/v1/auth/logout)
    const revoked = await revokeSessionByToken(pool, {
      tenantId: 'tnt_logout',
      rawRefreshToken: initial.rawRefreshToken
    });
    assert.equal(revoked, true, 'La sesión debió ser marcada como revocada en la BD');

    // Intentar rotar el token tras logout debe ser rechazado como reuso de sesión revocada
    await assert.rejects(
      async () => {
        await rotateSession(pool, {
          tenantId: 'tnt_logout',
          rawRefreshToken: initial.rawRefreshToken
        });
      },
      (err) => {
        assert.equal(err.code, 'TOKEN_REUSE_DETECTED');
        return true;
      }
    );
  });
});

test('AD-04 - operaciones de sesión funcionan bajo app_rw y revocan todos los accesos del usuario', async () => {
  await withTestDb(async (pool) => {
    const now = Date.now();
    await pool.query(`
      INSERT INTO tenants (id, name, slug, domain, status, created_at, updated_at)
      VALUES ('tnt_app_rw_auth', 'Tenant Auth RLS', 'tnt-app-rw-auth', 'auth-rls.test', 'ACTIVE', $1, $1);
    `, [now]);
    await pool.query(`
      INSERT INTO users (id, tenant_id, email, name, role, status, created_at)
      VALUES ('usr_app_rw_auth', 'tnt_app_rw_auth', 'user@auth-rls.test', 'Auth RLS', 'STUDENT', 'ACTIVE', $1);
    `, [now]);

    const currentRole = await withTenant(pool, 'tnt_app_rw_auth', async (client) => {
      const result = await client.query('SELECT current_user AS role;');
      return result.rows[0].role;
    });
    assert.equal(currentRole, 'app_rw');

    const first = await createSession(pool, { tenantId: 'tnt_app_rw_auth', userId: 'usr_app_rw_auth' });
    const second = await createSession(pool, { tenantId: 'tnt_app_rw_auth', userId: 'usr_app_rw_auth' });
    const revoked = await revokeUserSessions(pool, { tenantId: 'tnt_app_rw_auth', userId: 'usr_app_rw_auth' });
    assert.equal(revoked, 2);

    const rows = await withTenant(pool, 'tnt_app_rw_auth', async (client) => {
      const result = await client.query(
        'SELECT id, revoked FROM auth_sessions WHERE tenant_id = $1 ORDER BY id;',
        ['tnt_app_rw_auth']
      );
      return result.rows;
    });
    assert.equal(rows.length, 2);
    assert.ok(rows.every(row => row.revoked));
    assert.ok(first.session.id);
    assert.ok(second.session.id);
  });
});
