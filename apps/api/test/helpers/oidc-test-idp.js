import http from 'node:http';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';

export async function createOidcTestIdp({ clientId = 'client-123', clientSecret = 'test-client-secret' } = {}) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'daniela-test-rs256', alg: 'RS256', use: 'sig' };
  let requestCount = 0;
  let nonce = '';
  let idTokenClaims = {};
  let tokenError = 0;
  let invalidSignature = false;
  let discoveryIssuer;
  let beforeTokenResponse = null;

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requestCount++;
      void (async () => {
        const host = req.headers.host || '127.0.0.1';
        const issuer = discoveryIssuer || `http://${host}`;
        if (req.url === '/.well-known/openid-configuration') {
          res.writeHead(200, { 'content-type': 'application/json' });
          const endpoint = (path) => new URL(path, issuer.endsWith('/') ? issuer : `${issuer}/`).toString();
          return res.end(JSON.stringify({ issuer, authorization_endpoint: endpoint('authorize'), token_endpoint: endpoint('oauth2/v2.0/token'), jwks_uri: endpoint('jwks'), response_types_supported: ['code'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'], token_endpoint_auth_methods_supported: ['client_secret_post'] }));
        }
        if (req.url === '/jwks') {
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ keys: [jwk] }));
        }
        if (req.url?.includes('/token')) {
          if (tokenError) {
            res.writeHead(tokenError, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: 'invalid_grant' }));
          }
          const form = new URLSearchParams(body);
          if (!form.get('code') || !form.get('code_verifier') || form.get('client_id') !== clientId || form.get('client_secret') !== clientSecret) {
            res.writeHead(400, { 'content-type': 'application/json' });
            return res.end(JSON.stringify({ error: 'invalid_request' }));
          }
          if (beforeTokenResponse) {
            const hook = beforeTokenResponse;
            beforeTokenResponse = null;
            await hook();
          }
          const claims = {
            iss: issuer,
            aud: clientId,
            sub: 'oidc-test-subject-1',
            nonce,
            email: 'docente.verificado@andina.edu',
            email_verified: true,
            name: 'Docente OIDC de prueba',
            iat: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 300,
            ...idTokenClaims
          };
          let idToken = await new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: jwk.kid, typ: 'JWT' }).sign(privateKey);
          if (invalidSignature) {
            const parts = idToken.split('.');
            const pivot = Math.floor(parts[2].length / 2);
            parts[2] = `${parts[2].slice(0,pivot)}${parts[2][pivot] === 'A' ? 'B' : 'A'}${parts[2].slice(pivot+1)}`;
            idToken = parts.join('.');
          }
          res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          return res.end(JSON.stringify({ access_token: 'test-access-token', id_token: idToken, token_type: 'Bearer', expires_in: 300 }));
        }
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'not_found' }));
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'mock_idp_failure' }));
      });
    });
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        const address = server.address();
        resolve({ port: address.port, url: `http://127.0.0.1:${address.port}` });
      });
    }),
    close: () => new Promise(resolve => server.close(resolve)),
    setNonce(value) { nonce = value; },
    setClaims(value) { idTokenClaims = { ...value }; },
    setTokenError(status) { tokenError = status; },
    setInvalidSignature(value) { invalidSignature = value; },
    setDiscoveryIssuer(value) { discoveryIssuer = value; },
    setBeforeTokenResponse(hook) { beforeTokenResponse = hook; },
    getRequestCount() { return requestCount; }
  };
}
