/**
 * scripts/check-html-escape.cjs
 * Verificador estático de seguridad anti-XSS (T072).
 * Falla si en mockup/js/** aparece innerHTML con interpolación (${)
 * sin usar U.html, U.raw o U.esc en la misma expresión.
 */

const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.join(__dirname, '..', 'mockup', 'js');
const EXCLUDE_DIRS = ['vendor'];

// Excepciones explícitas justificadas si las hubiere
const EXPLICIT_ALLOWLIST = [];

function getJsFiles(dir) {
  let files = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!EXCLUDE_DIRS.includes(entry.name)) {
        files = files.concat(getJsFiles(fullPath));
      }
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      files.push(fullPath);
    }
  }
  return files;
}

function checkFile(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split('\n');
  const violations = [];
  const trustedEscapeAliases = [...content.matchAll(/\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*U\.esc\b/g)].map(match => match[1]);
  const escapeFunctions = ['U\\.esc', ...trustedEscapeAliases.map(alias => alias.replace(/\$/g, '\\$'))].join('|');
  const trustedEscapedValues = [...content.matchAll(new RegExp(`\\bconst\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(?:${escapeFunctions})\\s*\\(`, 'g'))].map(match => match[1]);

  // Buscar asignaciones a innerHTML
  const innerHtmlRegex = /\.innerHTML\s*=\s*([^;]+(?:;|\n|$))/g;
  let match;

  while ((match = innerHtmlRegex.exec(content)) !== null) {
    const expr = match[1].trim();
    const index = match.index;
    const lineNumber = content.substring(0, index).split('\n').length;

    // Si tiene interpolación `${`
    if (expr.includes('${')) {
      const isSafe =
        expr.includes('U.html') ||
        expr.includes('U.raw(') ||
        expr.includes('U.esc(') ||
        expr.includes('U.sanitize(') ||
        trustedEscapeAliases.some(alias => new RegExp(`\\b${alias}\\s*\\(`).test(expr)) ||
        trustedEscapedValues.some(alias => expr.includes('${' + alias));

      const relPath = path.relative(path.join(__dirname, '..'), filePath).replace(/\\/g, '/');
      const isAllowed = EXPLICIT_ALLOWLIST.some(item =>
        relPath === item.file && lineNumber === item.line
      );

      if (!isSafe && !isAllowed) {
        violations.push({
          file: relPath,
          line: lineNumber,
          expr: expr.slice(0, 100)
        });
      }
    }
  }

  return violations;
}

function run() {
  const files = getJsFiles(ROOT_DIR);
  const allViolations = [];

  for (const f of files) {
    const fileViolations = checkFile(f);
    if (fileViolations.length > 0) {
      allViolations.push(...fileViolations);
    }
  }

  console.log(`🛡️  check-html-escape: Escaneados ${files.length} archivos en mockup/js/`);

  if (allViolations.length > 0) {
    console.error(`❌ Se encontraron ${allViolations.length} posibles vulnerabilidades XSS en innerHTML:`);
    allViolations.forEach(v => {
      console.error(`  - ${v.file}:${v.line} -> ${v.expr}`);
    });
    process.exit(1);
  }

  console.log('✅ 0 vulnerabilidades detectadas: Todos los innerHTML con interpolación están protegidos por U.html/U.raw/U.esc/U.sanitize.');
}

run();
