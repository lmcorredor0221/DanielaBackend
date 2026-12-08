import { signAccessToken } from '../../dist/security/tokens.js';
import { createSession } from '../../dist/security/sessions.js';

/** Issue a test access token backed by a real disposable auth_sessions row. */
export async function issueTestAccessToken(pool, claims, { sign = signAccessToken, authMethod = 'LOCAL' } = {}) {
  if (!pool || !claims?.tid || !claims?.sub) throw new Error('Test session requires a pool, tenant ID, and user ID.');
  const created = await createSession(pool, {
    tenantId: claims.tid,
    userId: claims.sub,
    authMethod,
    authPolicyVersion: 1
  });
  return sign({ ...claims, sid: created.session.id });
}
