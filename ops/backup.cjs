#!/usr/bin/env node
/**
 * Logical, schema-scoped backup for relational records and referenced local blobs.
 * A completed archive is published by renaming its staging directory.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pg = require('pg');

const ROOT = path.resolve(__dirname, '..');
const BACKUP_DIR = path.join(ROOT, 'ops/backups');
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

function quoteIdentifier(value) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`Identificador PostgreSQL no permitido: ${value}`);
  return `"${value}"`;
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeStorageName(storageKey) {
  if (typeof storageKey !== 'string' || !storageKey || storageKey.includes('\0')) {
    throw new Error('La tabla files contiene un storage_key vacío o inválido.');
  }
  const name = storageKey.replace(/\.\./g, '').replace(/[\\/]/g, '_');
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) {
    throw new Error(`storage_key no válido para el almacén local: ${storageKey}`);
  }
  return name;
}

async function listTables(client, schemaName) {
  const result = await client.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name`,
    [schemaName]
  );
  return result.rows.map(row => row.table_name);
}

async function getColumns(client, schemaName, tableName) {
  const result = await client.query(
    `SELECT column_name, data_type, udt_name, is_generated, is_identity, column_default, ordinal_position
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position`,
    [schemaName, tableName]
  );
  return result.rows
    .map(row => ({
      name: row.column_name,
      dataType: row.data_type,
      udtName: row.udt_name,
      generated: row.is_generated === 'ALWAYS',
      identity: row.is_identity === 'YES',
      hasDefault: row.column_default !== null
    }));
}

async function getPrimaryKey(client, schemaName, tableName) {
  const result = await client.query(
    `SELECT a.attname AS column_name
     FROM pg_index i
     JOIN pg_class t ON t.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = t.relnamespace
     JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord) ON true
     JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
     WHERE n.nspname = $1 AND t.relname = $2 AND i.indisprimary
     ORDER BY k.ord`,
    [schemaName, tableName]
  );
  return result.rows.map(row => row.column_name);
}

function encodeRow(row, columns) {
  const output = {};
  for (const column of columns) {
    const value = row[column.name];
    output[column.name] = column.udtName === 'bytea' && Buffer.isBuffer(value)
      ? { __backupType: 'bytea', base64: value.toString('base64') }
      : value;
  }
  return output;
}

async function readRows(client, schemaName, tableName, columns, primaryKey) {
  const selected = columns.map(column => quoteIdentifier(column.name)).join(', ');
  const order = primaryKey.length
    ? primaryKey.map(quoteIdentifier).join(', ')
    : 'to_jsonb(t)::text';
  const result = await client.query(
    `SELECT ${selected} FROM ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)} AS t ORDER BY ${order}`
  );
  return result.rows.map(row => encodeRow(row, columns));
}

function resolveBlobPath(root, storageKey) {
  const rootPath = path.resolve(root);
  const target = path.resolve(rootPath, safeStorageName(storageKey));
  if (path.dirname(target) !== rootPath) throw new Error(`La ruta del blob sale del directorio permitido: ${storageKey}`);
  return target;
}

async function copyReferencedBlobs(stageDir, sourceBlobDir, fileRows) {
  const output = [];
  const seenKeys = new Map();
  const seenNames = new Map();
  const storageColumn = fileRows.length ? Object.keys(fileRows[0]).find(key => key === 'storage_key') : null;
  if (fileRows.length && !storageColumn) throw new Error('La tabla files no expone storage_key; no se puede verificar el almacén de blobs.');

  for (const row of fileRows) {
    const storageKey = row.storage_key;
    if (seenKeys.has(storageKey)) continue;
    const name = safeStorageName(storageKey);
    if (seenNames.has(name) && seenNames.get(name) !== storageKey) {
      throw new Error(`Dos storage_key distintos colisionan en el nombre local ${name}.`);
    }
    seenKeys.set(storageKey, true);
    seenNames.set(name, storageKey);
    const sourcePath = resolveBlobPath(sourceBlobDir, storageKey);
    let sourceStat;
    try {
      sourceStat = await fs.promises.lstat(sourcePath);
    } catch (error) {
      throw new Error(`Blob referenciado no encontrado (${storageKey}): ${error.message}`);
    }
    if (!sourceStat.isFile() || sourceStat.isSymbolicLink()) throw new Error(`El blob referenciado no es un archivo regular: ${storageKey}`);
    const bytes = await fs.promises.readFile(sourcePath);
    const destination = path.join(stageDir, 'blobs', name);
    await fs.promises.mkdir(path.dirname(destination), { recursive: true });
    await fs.promises.writeFile(destination, bytes, { flag: 'wx' });
    const copied = await fs.promises.readFile(destination);
    const sha256 = digest(copied);
    if (copied.length !== bytes.length || sha256 !== digest(bytes)) throw new Error(`La copia del blob no coincide: ${storageKey}`);
    output.push({ storageKey, file: path.posix.join('blobs', name), size: copied.length, sha256 });
  }
  return output;
}

async function createBackup(customDbUrl, outputDir = BACKUP_DIR, options = {}) {
  const dbUrl = customDbUrl || process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('DATABASE_URL must be explicitly configured.');
  const schemaName = options.schemaName || 'public';
  const blobDir = path.resolve(options.blobDir || path.join(ROOT, 'storage/blobs'));
  quoteIdentifier(schemaName);
  const absoluteOutputDir = path.resolve(outputDir);
  await fs.promises.mkdir(absoluteOutputDir, { recursive: true });
  const runId = `${new Date().toISOString().replace(/[:.]/g, '-')}_${process.pid}_${crypto.randomBytes(3).toString('hex')}`;
  const stagingDir = path.join(absoluteOutputDir, `.staging_${runId}`);
  const completedDir = path.join(absoluteOutputDir, `backup_${runId}`);
  await fs.promises.mkdir(stagingDir, { recursive: false });
  const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
  let client;
  let transactionOpen = false;

  try {
    client = await pool.connect();
    await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
    transactionOpen = true;
    const schemaResult = await client.query('SELECT 1 FROM information_schema.schemata WHERE schema_name = $1', [schemaName]);
    if (!schemaResult.rowCount) throw new Error(`El esquema origen no existe: ${schemaName}`);
    const tableNames = await listTables(client, schemaName);
    const metadata = {
      version: '2.1.0',
      createdAt: new Date().toISOString(),
      schemaName,
      tables: {},
      blobs: []
    };
    const exportedRows = new Map();

    for (const tableName of tableNames) {
      const columns = await getColumns(client, schemaName, tableName);
      if (!columns.length) throw new Error(`No hay columnas exportables para ${schemaName}.${tableName}`);
      const primaryKey = await getPrimaryKey(client, schemaName, tableName);
      const rows = await readRows(client, schemaName, tableName, columns, primaryKey);
      const fileName = `tables/${tableName}.json`;
      const bytes = Buffer.from(JSON.stringify(rows, null, 2), 'utf8');
      const destination = path.join(stagingDir, ...fileName.split('/'));
      await fs.promises.mkdir(path.dirname(destination), { recursive: true });
      await fs.promises.writeFile(destination, bytes, { flag: 'wx' });
      metadata.tables[tableName] = {
        count: rows.length,
        file: fileName,
        sha256: digest(bytes),
        columns,
        primaryKey
      };
      exportedRows.set(tableName, rows);
    }

    const fileRows = exportedRows.get('files') || [];
    metadata.blobs = await copyReferencedBlobs(stagingDir, blobDir, fileRows);
    const manifestPathInStage = path.join(stagingDir, 'manifest.json');
    await fs.promises.writeFile(manifestPathInStage, JSON.stringify(metadata, null, 2), { flag: 'wx' });
    await client.query('COMMIT');
    transactionOpen = false;
    client.release();
    client = undefined;
    await pool.end();
    await fs.promises.rename(stagingDir, completedDir);
    const manifestPath = path.join(completedDir, 'manifest.json');
    console.log(`[backup] Manifiesto verificado generado en: ${manifestPath}`);
    return { manifestPath, metadata };
  } catch (error) {
    if (transactionOpen && client) await client.query('ROLLBACK').catch(() => {});
    if (client) client.release();
    await pool.end().catch(() => {});
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
    throw error;
  }
}

if (require.main === module) {
  const dbUrl = process.argv[2] || process.env.DATABASE_URL;
  const outputDir = process.argv[3] || BACKUP_DIR;
  const schemaName = process.argv[4] || 'public';
  const blobDir = process.argv[5];
  createBackup(dbUrl, outputDir, { schemaName, blobDir }).then(() => console.log('[backup] Proceso finalizado con éxito.')).catch(error => {
    console.error('[backup] Error:', error);
    process.exit(1);
  });
}

module.exports = { createBackup };
