'use strict';
/** Process-wide egress guard for disposable BL runs. */
const path = require('node:path');
const cp = require('node:child_process');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const normalizeHost = value => String(value || '').replace(/^\[|\]$/g, '').toLowerCase();
function target(input, options, protocol) {
  let host = '';
  let scheme = protocol;
  if (typeof input === 'string' || input instanceof URL) {
    const url = new URL(String(input));
    host = url.hostname;
    scheme = url.protocol;
  } else if (input && typeof input === 'object') {
    const optionsObject = input;
    host = optionsObject.hostname || optionsObject.host || optionsObject.servername || '';
    scheme = optionsObject.protocol || scheme;
    if (optionsObject.socketPath || optionsObject.path && !host) throw new Error('BL-04 egress blocked: non-loopback socket target.');
  }
  if (!host && options && typeof options === 'object') host = options.hostname || options.host || '';
  if (!host) host = 'localhost';
  if (!LOOPBACK.has(normalizeHost(host))) throw new Error(`BL-04 egress blocked: ${scheme || 'tcp:'}//${host}.`);
}
function assertLoopbackUrl(input) {
  const url = input instanceof URL ? input : new URL(typeof input === 'string' ? input : input?.url);
  if (!['http:', 'https:'].includes(url.protocol) || !LOOPBACK.has(normalizeHost(url.hostname))) {
    throw new Error('BL-04 egress blocked: non-loopback HTTP request.');
  }
  return url;
}

if (!globalThis.__danielaBaselineEgressGuard) {
  const originalFetch = globalThis.fetch;
  if (originalFetch) globalThis.fetch = (input, init = {}) => {
    assertLoopbackUrl(input instanceof Request ? input.url : input);
    return originalFetch(input, { ...init, redirect: 'manual' });
  };
  for (const [mod, scheme] of [[http, 'http:'], [https, 'https:']]) {
    const request = mod.request.bind(mod);
    const get = mod.get.bind(mod);
    mod.request = (input, options, callback) => {
      target(input, options, scheme);
      return request(input, options, callback);
    };
    mod.get = (input, options, callback) => {
      target(input, options, scheme);
      return get(input, options, callback);
    };
  }
  const socketConnect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function guardedConnect(...args) {
    const first = args[0];
    let host;
    if (typeof first === 'object' && first) {
      if (first.path) throw new Error('BL-04 egress blocked: non-TCP socket target.');
      host = first.host || first.hostname || 'localhost';
    } else {
      host = typeof args[1] === 'string' ? args[1] : (args[1]?.host || 'localhost');
    }
    target({ host }, null, 'tcp:');
    return socketConnect.apply(this, args);
  };
  for (const method of ['connect', 'createConnection']) {
    const original = net[method].bind(net);
    net[method] = (...args) => {
      const first = args[0];
      const host = typeof first === 'object' && first ? (first.host || first.hostname || 'localhost')
        : (typeof args[1] === 'string' ? args[1] : 'localhost');
      target({ host }, null, 'tcp:');
      return original(...args);
    };
  }
  const tlsConnect = tls.connect.bind(tls);
  tls.connect = (options, ...args) => {
    target(options, null, 'tls:');
    return tlsConnect(options, ...args);
  };
  const allowedNode = path.resolve(process.execPath).toLowerCase();
  const isAllowedExecutable = executable => {
    if (!executable) return false;
    const supplied = String(executable).replace(/^["']|["']$/g, '');
    return path.resolve(supplied).toLowerCase() === allowedNode
      || path.basename(supplied).toLowerCase() === path.basename(allowedNode);
  };
  for (const method of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'fork']) {
    const original = cp[method].bind(cp);
    cp[method] = (file, ...args) => {
      if (!isAllowedExecutable(file)) throw new Error(`BL-04 subprocess blocked: ${path.basename(String(file))}.`);
      return original(file, ...args);
    };
  }
  for (const method of ['exec', 'execSync']) {
    cp[method] = () => { throw new Error('BL-04 subprocess blocked: shell execution is disabled.'); };
  }
  globalThis.__danielaBaselineEgressGuard = true;
}
module.exports = { assertLoopbackUrl };

