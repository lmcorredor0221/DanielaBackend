import { existsSync } from 'node:fs';

// Transformed source tests run as data: modules. Resolve imports against the
// original file, after injecting the test's explicit ports/mocks.
export function resolveSourceImports(script, originalUrl) {
  return script.replace(/(\bfrom\s*|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"]+)\2/g,
    (_, prefix, quote, specifier) => {
      let target = new URL(specifier, originalUrl);
      if (target.pathname.endsWith('.js') && !existsSync(target)) {
        const source = new URL(target.href.replace(/\.js$/, '.ts'));
        if (existsSync(source)) target = source;
      }
      return `${prefix}${quote}${target.href}${quote}`;
    });
}
