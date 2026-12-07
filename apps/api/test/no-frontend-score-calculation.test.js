import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const source = path => readFileSync(resolve(process.cwd(), path), 'utf8');

test('academic UI and local tutor do not call a browser-side evaluator or rubric calculator', () => {
  const files = [
    'mockup/js/views/docente/creator.js',
    'mockup/js/views/estudiante/session.js',
    'mockup/js/core/tutor.js',
    'mockup/js/core/domain.js'
  ];
  for (const file of files) {
    const text = source(file);
    assert.equal(/App\.evaluator\b/.test(text), false, `${file} must not invoke or define a client evaluator`);
    assert.equal(/App\.rubricEngine\s*=|App\.rubricEngine\.compute\s*\(/.test(text), false, `${file} must not define/call a client rubric engine`);
    assert.equal(/computeWorkshopProportionalScore\s*\(/.test(text), false, `${file} must not calculate a client workshop score`);
  }
  assert.equal(/LOCAL_DEMO_FALLBACK|authoring\/simulate|crSbEval|App\.tutor\.respond/.test(source(files[0])), false, 'creator must use the server preview only');
});

test('frontend entrypoint and release build do not load the legacy demo seed', () => {
  assert.equal(/(?:src|href)\s*=\s*['"][^'"]*\bseed\.js\b/i.test(source('mockup/index.html')), false, 'entrypoint must not load demo seed data');
  assert.ok(source('scripts/build-web.cjs').includes("'js/data/seed.js'"), 'release build must exclude the legacy seed');
});
