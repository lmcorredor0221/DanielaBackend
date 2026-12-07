const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

export function assertLocalE2ERequest(input) {
  const rawUrl = input instanceof URL ? input.href : (typeof input === 'string' ? input : input?.url);
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    throw new Error('E2E safety: invalid outbound URL blocked.');
  }
  if (!['http:', 'https:'].includes(target.protocol) || !LOOPBACK_HOSTS.has(target.hostname.toLowerCase())) {
    throw new Error(`E2E safety: outbound request blocked (${target.protocol}//${target.host}).`);
  }
  return target;
}

export function installE2ENetworkGuard() {
  if (globalThis.__danielaE2ENetworkGuardInstalled) return;
  const nativeFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = (input, init = {}) => {
    assertLocalE2ERequest(input);
    return nativeFetch(input, { ...init, redirect: 'manual' });
  };
  globalThis.__danielaE2ENetworkGuardInstalled = true;
}
