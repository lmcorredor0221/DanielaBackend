#!/usr/bin/env node
/**
 * scripts/build-web.cjs
 * Pipeline de construcción del frontend para producción (T081).
 * - Minifica y empaqueta recursos de `mockup/` hacia `dist/` usando esbuild si está disponible,
 *   o copia con hash de contenido reproducible.
 * - `dist/` permanece ignorado en git (.gitignore).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'mockup');
const DIST_DIR = path.join(ROOT, 'dist');
const EXCLUDED_DIRS = new Set(['.git', '.github', 'coverage', 'dist', 'node_modules', 'playwright-report', 'scripts', 'test-results']);
const EXCLUDED_FILES = new Set([
  '.dockerignore', '.editorconfig', '.gitignore', '.gitmodules', '.nvmrc', '.prettierrc',
  'README.md', 'package-lock.json', 'package.json', 'js/data/seed.js'
]);

let esbuild = null;
try {
  esbuild = require('esbuild');
} catch {
  // esbuild opcional
}

console.log('[build-web] Iniciando pipeline de compilación del frontend...');

if (!fs.existsSync(DIST_DIR)) {
  fs.mkdirSync(DIST_DIR, { recursive: true });
}

function computeHash(content) {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 8);
}

// 1. Recorrer archivos de mockup/ recursivamente
const stats = { copied: 0, minified: 0, excluded: 0 };

function walkAndBuild(src, dst) {
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.isDirectory() && EXCLUDED_DIRS.has(entry.name)) {
      stats.excluded++;
      continue;
    }

    const sPath = path.join(src, entry.name);
    const dPath = path.join(dst, entry.name);
    const relativePath = path.relative(SRC_DIR, sPath).split(path.sep).join('/');

    if (EXCLUDED_FILES.has(relativePath)) {
      stats.excluded++;
      continue;
    }

    if (entry.isDirectory()) {
      if (!fs.existsSync(dPath)) fs.mkdirSync(dPath, { recursive: true });
      walkAndBuild(sPath, dPath);
    } else {
      const ext = path.extname(entry.name).toLowerCase();
      const content = fs.readFileSync(sPath);

      if (esbuild && (ext === '.js' || ext === '.css')) {
        try {
          const loader = ext === '.js' ? 'js' : 'css';
          const transformed = esbuild.transformSync(content.toString('utf8'), {
            loader,
            minify: true,
            legalComments: 'inline'
          });
          fs.writeFileSync(dPath, transformed.code, 'utf8');
          stats.minified++;
        } catch (err) {
          console.warn(`[build-web] Falló minificación de ${entry.name}, copiando directo:`, err.message);
          fs.writeFileSync(dPath, content);
          stats.copied++;
        }
      } else {
        // Copia directa
        fs.writeFileSync(dPath, content);
        stats.copied++;
      }
    }
  }
}

walkAndBuild(SRC_DIR, DIST_DIR);

// Remove only the stale generated seed artifact left by an older build.
const staleSeed = path.resolve(DIST_DIR, 'js', 'data', 'seed.js');
const distRoot = path.resolve(DIST_DIR) + path.sep;
if (staleSeed.startsWith(distRoot) && fs.existsSync(staleSeed) && fs.statSync(staleSeed).isFile()) {
  fs.unlinkSync(staleSeed);
}

console.log(`[build-web] ✅ Compilación finalizada: ${stats.minified} minificados, ${stats.copied} copiados, ${stats.excluded} excluidos en dist/`);
