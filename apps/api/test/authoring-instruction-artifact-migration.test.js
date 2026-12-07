import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withTestDb } from './helpers/db.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../');
const migration = fs.readFileSync(path.join(root, 'db/migrations/0059_authoring_instruction_compose_target.sql'), 'utf8');

test('0059 agrega el destino del compositor de forma compatible e idempotente', async () => {
  await withTestDb(async pool => {
    await pool.query(migration);
    const columns = await pool.query(`SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema=current_schema() AND table_name='authoring_model_response_artifacts'
        AND column_name IN ('compose_scope','compose_target','prompt_version') ORDER BY column_name`);
    assert.deepEqual(columns.rows.map(row => row.column_name), ['compose_scope','compose_target','prompt_version']);
    assert.ok(columns.rows.every(row => row.is_nullable === 'YES'), 'los artefactos históricos permanecen legibles sin metadatos nuevos');
    const constraint = await pool.query(`SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
      WHERE conname='chk_authoring_model_response_compose_scope' AND conrelid='authoring_model_response_artifacts'::regclass`);
    assert.match(constraint.rows[0]?.definition || '', /FULL.*PHASES.*HINTS.*RUBRIC.*ITEM/);
  }, { testUrl: process.env.TEST_DATABASE_URL });
});
