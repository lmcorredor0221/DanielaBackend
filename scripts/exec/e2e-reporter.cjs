'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(__dirname, '../..');
const RECOVERY_ROOT = path.join(ROOT, 'test-results', 'recovery');

function isWithin(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
}

function sanitize(value) {
  if (value == null) return null;
  return String(value)
    .split(ROOT).join('<repo>')
    .replace(/(https?:\/\/)[^/\s:@]+:[^@\s/]+@/gi, '$1[REDACTED]@')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/\b(?:sk|ds|rk)-[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]')
    .replace(/\b(api[_ -]?key|token|password|secret|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[REDACTED]')
    .slice(0, 3000);
}

function caseIdentity(test) {
  const source = path.relative(ROOT, test.location.file).split(path.sep).join('/');
  const titlePath = test.titlePath();
  const raw = source + ':' + test.location.line + ':' + titlePath.join(' › ');
  return {
    caseId: crypto.createHash('sha256').update(raw).digest('hex').slice(0, 20),
    spec: source,
    titlePath
  };
}

class IncrementalReporter {
  constructor() {
    const defaultDir = path.join(RECOVERY_ROOT, 'manual-' + process.pid, 'direct');
    this.outputDir = path.resolve(process.env.DANIELA_E2E_OUTPUT_DIR || defaultDir);
    this.logPath = path.resolve(process.env.DANIELA_E2E_CASE_LOG || path.join(this.outputDir, 'cases.jsonl'));
    if (!isWithin(RECOVERY_ROOT, this.outputDir) || !isWithin(this.outputDir, this.logPath)) {
      throw new Error('E2E reporter: evidencia fuera de test-results/recovery/.');
    }
    this.runId = process.env.DANIELA_E2E_RUN_ID || path.basename(path.dirname(this.outputDir));
    this.expectedTests = 0;
    this.started = 0;
    this.completed = 0;
    this.failedTests = 0;
    this.writeFailed = false;
    fs.mkdirSync(path.dirname(this.logPath), { recursive: true });
  }

  append(event) {
    try {
      fs.appendFileSync(this.logPath, JSON.stringify({
        schemaVersion: 1,
        runId: this.runId,
        timestamp: new Date().toISOString(),
        ...event
      }) + '\n', { encoding: 'utf8', flag: 'a' });
    } catch (error) {
      this.writeFailed = true;
      console.error('E2E reporter: no se pudo conservar el evento: ' + sanitize(error.message || error));
    }
  }

  onBegin(config, suite) {
    const tests = suite.allTests();
    this.expectedTests = tests.length;
    this.append({
      type: 'run_started',
      spec: process.env.DANIELA_E2E_SPEC || null,
      expectedTests: this.expectedTests,
      workers: config.workers,
      outputDir: path.relative(ROOT, this.outputDir).split(path.sep).join('/')
    });
  }

  onTestBegin(test) {
    this.started += 1;
    const identity = caseIdentity(test);
    this.append({ type: 'case_started', ...identity, retry: Array.isArray(test.results) ? test.results.length : 0 });
  }

  onTestEnd(test, result) {
    this.completed += 1;
    if (result.status !== test.expectedStatus) this.failedTests += 1;
    const identity = caseIdentity(test);
    const errors = (result.errors || []).map(item => sanitize(item.message || item)).filter(Boolean);
    this.append({
      type: 'case_finished',
      ...identity,
      status: result.status,
      expectedStatus: test.expectedStatus,
      retry: result.retry,
      durationMs: result.duration,
      errors
    });
  }

  onEnd(result) {
    this.append({
      type: 'run_finished',
      status: result.status,
      expectedTests: this.expectedTests,
      startedTests: this.started,
      completedTests: this.completed,
      failedTests: this.failedTests,
      interrupted: result.status === 'interrupted'
    });
    if (this.writeFailed) process.exitCode = 1;
  }
}

module.exports = IncrementalReporter;
module.exports.sanitize = sanitize;
module.exports.caseIdentity = caseIdentity;
