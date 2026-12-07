#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const entry = path.resolve(__dirname, '../apps/api/dist/platform-server.js');
if (!process.env.PLATFORM_DATABASE_URL || !process.env.PLATFORM_JWT_SECRET) {
  console.error('Faltan PLATFORM_DATABASE_URL o PLATFORM_JWT_SECRET; no se usa el pool ni el secreto institucional como fallback.');
  process.exit(1);
}
if (!fs.existsSync(entry)) {
  console.error('No existe apps/api/dist/platform-server.js. Compila primero con: node scripts/exec/run.cjs build api --force');
  process.exit(1);
}

const child = spawn(process.execPath, [entry], { stdio: 'inherit', env: process.env });
const forward = (signal) => { if (!child.killed) child.kill(signal); };
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
child.on('exit', (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  else process.exitCode = code ?? 1;
});
