// Pure source loader: no build/dist, DB, provider, environment or filesystem writes.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

export async function loadEvaluationServiceSource() {
  const source = new URL('../src/evaluator/evaluation-service.ts', import.meta.url);
  const domain = new URL('../../domain/src/index.ts', import.meta.url).href;
  const normalizer = new URL('../src/evaluator/evaluator-normalizer.ts', import.meta.url).href;
  const javascript = ts.transpileModule(fs.readFileSync(fileURLToPath(source), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
  }).outputText
    .replace(/from ['"]@plataforma\/domain['"]/, `from '${domain}'`)
    .replace(/from ['"]\.\/evaluator-normalizer\.js['"]/, `from '${normalizer}'`);
  return import(`data:text/javascript;base64,${Buffer.from(javascript).toString('base64')}`);
}
