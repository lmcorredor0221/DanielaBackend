import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface RuntimeModuleFingerprint {
  module: string;
  sha256: string;
}

/** Called from a module during its own evaluation so the running process identifies the loaded source. */
export function fingerprintLoadedModule(moduleUrl: string): RuntimeModuleFingerprint {
  const filePath = fileURLToPath(moduleUrl);
  return {
    module: path.relative(process.cwd(), filePath).replace(/\\/g, '/'),
    sha256: createHash('sha256').update(readFileSync(filePath)).digest('hex')
  };
}

export const RUNTIME_ATTESTATION_MODULE = fingerprintLoadedModule(import.meta.url);
