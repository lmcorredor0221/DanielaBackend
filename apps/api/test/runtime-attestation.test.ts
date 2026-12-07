import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fingerprintLoadedModule, RUNTIME_ATTESTATION_MODULE } from '../src/runtime-attestation.js';
import { AUTHORING_GENERATION_RUNTIME_FINGERPRINT } from '../src/application/authoring/generation.service.js';
import { PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT } from '../src/application/authoring/pedagogical-quality.service.js';

test('la atestación calcula hashes del código fuente cargado y limita la salida a rutas relativas', () => {
  for (const fingerprint of [RUNTIME_ATTESTATION_MODULE, AUTHORING_GENERATION_RUNTIME_FINGERPRINT, PEDAGOGICAL_QUALITY_RUNTIME_FINGERPRINT]) {
    assert.match(fingerprint.module, /^apps\/api\/src\//);
    assert.match(fingerprint.sha256, /^[a-f0-9]{64}$/);
    const actual = createHash('sha256').update(readFileSync(resolve(process.cwd(), fingerprint.module))).digest('hex');
    assert.equal(fingerprint.sha256, actual);
    assert.doesNotMatch(fingerprint.module, /password|secret|key=/i);
  }
});

test('la huella se calcula al evaluar el propio módulo, no desde un manifiesto de build mutable', () => {
  const current = fingerprintLoadedModule(import.meta.url);
  assert.equal(current.module, 'apps/api/test/runtime-attestation.test.ts');
  assert.equal(current.sha256, createHash('sha256').update(readFileSync(fileURLToPath(import.meta.url))).digest('hex'));
});
