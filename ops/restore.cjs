#!/usr/bin/env node
/**
 * Verify and restore a v2 schema backup into a matching, empty schema.
 * Database rows are transactional; newly installed blobs are compensated on failure.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const pg = require('pg');

const ROOT = path.resolve(__dirname, '..');
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;

function quoteIdentifier(value) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw new Error(`Identificador PostgreSQL no permitido: ${value}`);
  return `"${value}"`;
}

function digest(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function safeStorageName(storageKey) {
  if (typeof storageKey !== 'string' || !storageKey || storageKey.includes('\0')) throw new Error('storage_key vacío o inválido.');
  const name = storageKey.replace(/\.\./g, '').replace(/[\\/]/g, '_');
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error(`storage_key no válido: ${storageKey}`);
  return name;
}

function resolveContained(root, relativePath, label) {
  if (typeof relativePath !== 'string' || !relativePath || path.isAbsolute(relativePath) || relativePath.includes('\0')) {
    throw new Error(`${label}: ruta relativa inválida.`);
  }
  const normalized = relativePath.replace(/\\/g, '/');
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(`${label}: ruta fuera del archivo de backup.`);
  const rootPath = path.resolve(root);
  const target = path.resolve(rootPath, ...normalized.split('/'));
  if (!target.startsWith(`${rootPath}${path.sep}`)) throw new Error(`${label}: ruta fuera del archivo de backup.`);
  return target;
}

async function readVerifiedFile(root, relativePath, expectedHash, label) {
  const filePath = resolveContained(root, relativePath, label);
  let stat;
  try {
    stat = await fs.promises.lstat(filePath);
  } catch (error) {
    throw new Error(`${label}: archivo faltante (${relativePath}): ${error.message}`);
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${label}: no es un archivo regular (${relativePath}).`);
  const realRoot = await fs.promises.realpath(root);
  const realFile = await fs.promises.realpath(filePath);
  if (!realFile.startsWith(`${realRoot}${path.sep}`)) throw new Error(`${label}: enlace fuera del archivo de backup.`);
  const bytes = await fs.promises.readFile(filePath);
  const actualHash = digest(bytes);
  if (actualHash !== expectedHash) throw new Error(`${label}: checksum SHA-256 no coincide (${relativePath}).`);
  return { filePath, bytes };
}

function validateManifest(manifest) {
  if (!manifest || !['2.0.0', '2.1.0'].includes(manifest.version) || !manifest.tables || Array.isArray(manifest.tables) || !Array.isArray(manifest.blobs)) {
    throw new Error('Manifiesto no soportado o inválido. Se requiere el formato 2.0.0/2.1.0 con datos y blobs completos.');
  }
  quoteIdentifier(manifest.schemaName);
  const tableNames = Object.keys(manifest.tables);
  if (!tableNames.length) throw new Error('El manifiesto no contiene tablas.');
  for (const tableName of tableNames) {
    quoteIdentifier(tableName);
    const info = manifest.tables[tableName];
    if (!info || !Number.isInteger(info.count) || info.count < 0 || !Array.isArray(info.columns) || !Array.isArray(info.primaryKey)) {
      throw new Error(`Metadatos inválidos para la tabla ${tableName}.`);
    }
    const names = new Set();
    for (const column of info.columns) {
      quoteIdentifier(column.name);
      if (names.has(column.name) || typeof column.udtName !== 'string'
        || (manifest.version === '2.1.0' && typeof column.generated !== 'boolean')) throw new Error(`Columna inválida o duplicada en ${tableName}.`);
      names.add(column.name);
    }
    if (!names.size) throw new Error(`La tabla ${tableName} no contiene columnas restaurables.`);
    for (const key of info.primaryKey) {
      // v2.0 omitted generated columns from row files. Keep those archives readable,
      // but defer the safe target-emptiness decision until the schema is inspected.
      if (!names.has(key) && manifest.version !== '2.0.0') throw new Error(`Clave primaria inválida en ${tableName}.${key}.`);
    }
  }
  for (const blob of manifest.blobs) {
    if (!blob || typeof blob.storageKey !== 'string' || !Number.isInteger(blob.size) || blob.size < 0) throw new Error('Metadatos inválidos en blob del manifiesto.');
    safeStorageName(blob.storageKey);
  }
}

// Kept outside validateManifest so the entire archive is checked before a DB connection.
async function validateArchive(manifestPath) {
  const absoluteManifest = path.resolve(manifestPath);
  let manifestStat;
  try {
    manifestStat = await fs.promises.lstat(absoluteManifest);
  } catch (error) {
    throw new Error(`Manifiesto de backup no encontrado: ${error.message}`);
  }
  if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) throw new Error('El manifiesto debe ser un archivo regular.');
  const backupDir = path.dirname(absoluteManifest);
  const manifest = JSON.parse(await fs.promises.readFile(absoluteManifest, 'utf8'));
  validateManifest(manifest);

  const tableData = new Map();
  for (const [tableName, info] of Object.entries(manifest.tables)) {
    const verified = await readVerifiedFile(backupDir, info.file, info.sha256, `Tabla ${tableName}`);
    const rows = JSON.parse(verified.bytes.toString('utf8'));
    if (!Array.isArray(rows) || rows.length !== info.count) throw new Error(`Conteo de filas inválido en ${tableName}.`);
    const columns = new Set(info.columns.map(column => column.name));
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== columns.size || Object.keys(row).some(key => !columns.has(key))) {
        throw new Error(`Estructura de fila inválida en ${tableName}.`);
      }
    }
    tableData.set(tableName, { rows, bytes: verified.bytes });
  }

  const referencedStorageKeys = new Set();
  const filesInfo = tableData.get('files');
  if (filesInfo) {
    for (const row of filesInfo.rows) {
      if (typeof row.storage_key !== 'string' || !row.storage_key) throw new Error('La tabla files tiene un storage_key inválido.');
      referencedStorageKeys.add(row.storage_key);
    }
  }
  const manifestStorageKeys = new Set(manifest.blobs.map(blob => blob.storageKey));
  if (referencedStorageKeys.size !== manifestStorageKeys.size || [...referencedStorageKeys].some(key => !manifestStorageKeys.has(key))) {
    throw new Error('La lista de blobs del manifiesto no coincide con los archivos referenciados por la tabla files.');
  }

  const blobNames = new Set();
  for (const blob of manifest.blobs) {
    const name = safeStorageName(blob.storageKey);
    if (blobNames.has(name)) throw new Error(`Nombre de archivo blob duplicado: ${name}`);
    blobNames.add(name);
    const verified = await readVerifiedFile(backupDir, blob.file, blob.sha256, `Blob ${blob.storageKey}`);
    if (verified.bytes.length !== blob.size) throw new Error(`Tamaño de blob no coincide: ${blob.storageKey}`);
    blob.bytes = verified.bytes;
  }
  return { manifest, backupDir, tableData };
}

function decodeRow(row, columns) {
  const output = { ...row };
  for (const column of columns) {
    const value = output[column.name];
    if (column.udtName === 'bytea' && value !== null && value !== undefined) {
      if (!value || value.__backupType !== 'bytea' || typeof value.base64 !== 'string') throw new Error(`Valor bytea inválido para ${column.name}.`);
      output[column.name] = Buffer.from(value.base64, 'base64');
    }
  }
  return output;
}

function sqlValue(value, column) {
  if (value === null || value === undefined) return value;
  if (column.udtName === 'bytea') return value;
  if (column.dataType === 'json' || column.dataType === 'jsonb') return JSON.stringify(value);
  return value;
}

async function getTargetTables(client, schemaName) {
  const result = await client.query(
    `SELECT table_name FROM information_schema.tables WHERE table_schema=$1 AND table_type='BASE TABLE' ORDER BY table_name`,
    [schemaName]
  );
  return result.rows.map(row => row.table_name);
}

async function getTargetColumns(client, schemaName, tableName) {
  const result = await client.query(
    `SELECT column_name, data_type, udt_name, is_generated, is_identity, column_default
     FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2 ORDER BY ordinal_position`,
    [schemaName, tableName]
  );
  return result.rows.map(row => ({
    name: row.column_name,
    dataType: row.data_type,
    udtName: row.udt_name,
    generated: row.is_generated === 'ALWAYS',
    identity: row.is_identity === 'YES',
    hasDefault: row.column_default !== null,
    columnDefault: row.column_default
  }));
}

async function getTargetPrimaryKey(client, schemaName, tableName) {
  const result = await client.query(
    `SELECT a.attname AS column_name
     FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     JOIN unnest(i.indkey) WITH ORDINALITY AS k(attnum,ord) ON true
     JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
     WHERE n.nspname=$1 AND t.relname=$2 AND i.indisprimary ORDER BY k.ord`,
    [schemaName, tableName]
  );
  return result.rows.map(row => row.column_name);
}

async function tableRows(client, schemaName, tableName, columns, primaryKey) {
  const selection = columns.map(column => quoteIdentifier(column.name)).join(', ');
  const order = primaryKey.length ? primaryKey.map(quoteIdentifier).join(', ') : 'to_jsonb(t)::text';
  const result = await client.query(`SELECT ${selection} FROM ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)} AS t ORDER BY ${order}`);
  return result.rows.map(row => {
    const output = {};
    for (const column of columns) {
      const value = row[column.name];
      output[column.name] = column.udtName === 'bytea' && Buffer.isBuffer(value)
        ? { __backupType: 'bytea', base64: value.toString('base64') }
        : value;
    }
    return output;
  });
}

function migrationLedgerDigest(rows) {
  if (rows.some(row => typeof row.version !== 'string' || typeof row.checksum !== 'string')) {
    throw new Error('Ledger schema_migrations inválido; se esperan columnas version y checksum.');
  }
  const semanticRows = rows.map(row => ({ version: row.version, checksum: row.checksum }))
    .sort((left, right) => left.version.localeCompare(right.version));
  return digest(Buffer.from(JSON.stringify(semanticRows), 'utf8'));
}

async function resetSequences(client, schemaName, tableName, columns) {
  for (const column of columns) {
    if (!column.identity && !String(column.columnDefault || '').includes('nextval(')) continue;
    const sequence = await client.query('SELECT pg_get_serial_sequence($1, $2) AS name', [`${schemaName}.${tableName}`, column.name]);
    const sequenceName = sequence.rows[0]?.name;
    if (!sequenceName) continue;
    const maximum = await client.query(`SELECT max(${quoteIdentifier(column.name)})::text AS value FROM ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)}`);
    const value = maximum.rows[0]?.value;
    if (value !== null && value !== undefined) {
      const current = await client.query('SELECT pg_sequence_last_value($1::regclass)::text AS value', [sequenceName]);
      const currentValue = current.rows[0]?.value;
      const nextValue = currentValue !== null && currentValue !== undefined && BigInt(currentValue) > BigInt(value) ? currentValue : value;
      await client.query('SELECT setval($1::regclass, $2::bigint, true)', [sequenceName, nextValue]);
    }
  }
}

async function restoreOrder(client, schemaName, tableNames) {
  const result = await client.query(
    `SELECT child.relname AS child_table, parent.relname AS parent_table
     FROM pg_constraint c
     JOIN pg_class child ON child.oid=c.conrelid JOIN pg_namespace child_ns ON child_ns.oid=child.relnamespace
     JOIN pg_class parent ON parent.oid=c.confrelid JOIN pg_namespace parent_ns ON parent_ns.oid=parent.relnamespace
     WHERE c.contype='f' AND child_ns.nspname=$1 AND parent_ns.nspname=$1`,
    [schemaName]
  );
  const tables = new Set(tableNames);
  const parents = new Map(tableNames.map(name => [name, new Set()]));
  const children = new Map(tableNames.map(name => [name, new Set()]));
  for (const row of result.rows) {
    if (!tables.has(row.child_table) || !tables.has(row.parent_table) || row.child_table === row.parent_table) continue;
    parents.get(row.child_table).add(row.parent_table);
    children.get(row.parent_table).add(row.child_table);
  }
  const ready = tableNames.filter(name => parents.get(name).size === 0).sort();
  const ordered = [];
  while (ready.length) {
    const parent = ready.shift();
    ordered.push(parent);
    for (const child of [...children.get(parent)].sort()) {
      parents.get(child).delete(parent);
      if (parents.get(child).size === 0) {
        ready.push(child);
        ready.sort();
      }
    }
  }
  if (ordered.length !== tableNames.length) {
    const unresolved = tableNames.filter(name => !ordered.includes(name));
    throw new Error(`Dependencias FK cíclicas no restaurables en el esquema destino: ${unresolved.join(', ')}`);
  }
  return ordered;
}

async function verifyTargetShape(client, schemaName, manifest, tableData) {
  const sourceNames = Object.keys(manifest.tables).sort();
  const targetNames = (await getTargetTables(client, schemaName)).sort();
  if (JSON.stringify(sourceNames) !== JSON.stringify(targetNames)) {
    throw new Error(`El esquema destino no tiene el mismo inventario de tablas que el backup (origen ${sourceNames.length}, destino ${targetNames.length}).`);
  }
  const rowsToInsert = new Map();
  for (const tableName of sourceNames) {
    const expectedColumns = manifest.tables[tableName].columns;
    const allTargetColumns = await getTargetColumns(client, schemaName, tableName);
    const sourceContainsGeneratedColumns = expectedColumns.some(column => column.generated === true);
    const actualColumns = sourceContainsGeneratedColumns ? allTargetColumns : allTargetColumns.filter(column => !column.generated);
    const expectedShape = expectedColumns.map(column => [column.name, column.udtName, column.generated === true]);
    const actualShape = actualColumns.map(column => [column.name, column.udtName, column.generated === true]);
    if (JSON.stringify(actualShape) !== JSON.stringify(expectedShape)) {
      throw new Error(`La definición de columnas no coincide para ${tableName}; aplique las migraciones compatibles antes de restaurar.`);
    }
    const primaryKey = await getTargetPrimaryKey(client, schemaName, tableName);
    const existingRows = await tableRows(client, schemaName, tableName, actualColumns, primaryKey);
    const sourceRows = tableData.get(tableName).rows;
    if (tableName === 'schema_migrations') {
      const sourceInfo = manifest.tables[tableName];
      if (existingRows.length !== sourceInfo.count || migrationLedgerDigest(existingRows) !== migrationLedgerDigest(sourceRows)) {
        throw new Error('El ledger schema_migrations destino no coincide con el backup; no se sobrescribe el historial de migraciones.');
      }
      rowsToInsert.set(tableName, []);
      continue;
    }
    if (!tableData.has(tableName)) throw new Error(`No se validó el contenido de ${tableName} antes de restaurar.`);
    if (!existingRows.length) {
      rowsToInsert.set(tableName, sourceRows);
      continue;
    }

    if (primaryKey.some(column => !sourceRows.every(row => Object.hasOwn(row, column)))) {
      throw new Error(`El backup 2.0 no contiene una parte generada de la PK en ${tableName}; para un destino con filas existentes genere un backup 2.1.0.`);
    }

    // Fresh migrated schemas can contain immutable catalogs/seeds. They are safe only
    // when every pre-existing key and value is byte-for-byte represented by the archive.
    if (!primaryKey.length) {
      const existingHash = digest(Buffer.from(JSON.stringify(existingRows, null, 2), 'utf8'));
      if (existingHash !== manifest.tables[tableName].sha256) throw new Error(`El destino contiene filas no verificadas en ${tableName}.`);
      rowsToInsert.set(tableName, []);
      continue;
    }
    const keyOf = row => JSON.stringify(primaryKey.map(column => row[column]));
    const sourceByKey = new Map(sourceRows.map(row => [keyOf(row), row]));
    const existingKeys = new Set();
    for (const row of existingRows) {
      const key = keyOf(row);
      const archived = sourceByKey.get(key);
      if (!archived || JSON.stringify(row) !== JSON.stringify(archived)) {
        throw new Error(`El destino contiene datos previos que no coinciden con el backup en ${tableName}.`);
      }
      existingKeys.add(key);
    }
    rowsToInsert.set(tableName, sourceRows.filter(row => !existingKeys.has(keyOf(row))));
  }
  return rowsToInsert;
}

function resolveTargetBlobPath(root, storageKey) {
  const rootPath = path.resolve(root);
  const target = path.resolve(rootPath, safeStorageName(storageKey));
  if (path.dirname(target) !== rootPath) throw new Error(`La ruta del blob sale del directorio permitido: ${storageKey}`);
  return target;
}

async function stageBlobs(blobDir, blobs) {
  await fs.promises.mkdir(blobDir, { recursive: true });
  const staged = [];
  try {
    for (const blob of blobs) {
      const target = resolveTargetBlobPath(blobDir, blob.storageKey);
      try {
        const stat = await fs.promises.lstat(target);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`El destino del blob no es un archivo regular: ${blob.storageKey}`);
        const current = await fs.promises.readFile(target);
        if (current.length !== blob.size || digest(current) !== blob.sha256) throw new Error(`Ya existe un blob destino con contenido distinto: ${blob.storageKey}`);
        staged.push({ ...blob, target, existing: true });
        continue;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const temp = path.join(blobDir, `.restore-${process.pid}-${crypto.randomBytes(8).toString('hex')}.tmp`);
      await fs.promises.writeFile(temp, blob.bytes, { flag: 'wx' });
      const bytes = await fs.promises.readFile(temp);
      if (bytes.length !== blob.size || digest(bytes) !== blob.sha256) throw new Error(`El blob temporal no coincide: ${blob.storageKey}`);
      staged.push({ ...blob, target, temp, existing: false });
    }
    return staged;
  } catch (error) {
    for (const blob of staged) if (blob.temp) await fs.promises.rm(blob.temp, { force: true }).catch(() => {});
    throw error;
  }
}

async function installStagedBlobs(staged, installed) {
  for (const blob of staged) {
    if (blob.existing) continue;
    try {
      await fs.promises.link(blob.temp, blob.target);
      installed.push(blob.target);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const current = await fs.promises.readFile(blob.target);
      if (current.length !== blob.size || digest(current) !== blob.sha256) throw new Error(`Colisión al instalar el blob: ${blob.storageKey}`);
    }
    await fs.promises.unlink(blob.temp);
    delete blob.temp;
  }
}

async function cleanupStaged(staged, installed, committed) {
  for (const blob of staged) if (blob.temp) await fs.promises.rm(blob.temp, { force: true }).catch(() => {});
  if (!committed) for (const file of installed) await fs.promises.rm(file, { force: true }).catch(() => {});
}

async function restoreBackup(manifestPath, targetDbUrl, options = {}) {
  const archive = await validateArchive(manifestPath);
  const { manifest, tableData } = archive;
  const schemaName = options.schemaName || manifest.schemaName;
  const blobDir = path.resolve(options.blobDir || path.join(ROOT, 'storage/blobs'));
  quoteIdentifier(schemaName);
  const dbUrl = targetDbUrl || process.env.DATABASE_URL;
  if (!dbUrl) throw new Error('Se requiere URL de PostgreSQL destino.');

  const pool = new pg.Pool({ connectionString: dbUrl, max: 1 });
  let client;
  let transactionOpen = false;
  let committed = false;
  let commitAttempted = false;
  let commitOutcomeUnknown = false;
  let staged = [];
  const installed = [];
  try {
    client = await pool.connect();
    const schema = await client.query('SELECT 1 FROM information_schema.schemata WHERE schema_name=$1', [schemaName]);
    if (!schema.rowCount) throw new Error(`El esquema destino no existe: ${schemaName}`);
    const rowsToInsert = await verifyTargetShape(client, schemaName, manifest, tableData);
    const orderedTables = await restoreOrder(client, schemaName, Object.keys(manifest.tables));
    staged = await stageBlobs(blobDir, manifest.blobs.map(blob => ({ ...blob, bytes: blob.bytes })));

    await client.query('BEGIN');
    transactionOpen = true;
    await client.query(`SET LOCAL search_path TO ${quoteIdentifier(schemaName)}, public`);
    await client.query('SET CONSTRAINTS ALL DEFERRED');
    // The archive already contains tutor profiles and their exact versions.
    // Suppress only the provisioning trigger during the transaction, keeping
    // foreign keys and all integrity/ledger triggers active. Rollback restores
    // its original state too; never disable triggers on the entire schema.
    const bootstrap = (await client.query(`SELECT t.tgenabled FROM pg_trigger t
      JOIN pg_class c ON c.oid=t.tgrelid JOIN pg_namespace n ON n.oid=c.relnamespace
      WHERE n.nspname=$1 AND c.relname='subjects' AND t.tgname='trg_subject_default_tutor_profile'`, [schemaName])).rows[0];
    if (bootstrap && bootstrap.tgenabled !== 'D') await client.query(`ALTER TABLE ${quoteIdentifier(schemaName)}.subjects DISABLE TRIGGER trg_subject_default_tutor_profile`);
    const restored = { tables: {}, totalRows: 0, blobs: manifest.blobs.length, verifiedRows: 0 };

    for (const tableName of orderedTables) {
      const info = manifest.tables[tableName];
      const targetColumns = await getTargetColumns(client, schemaName, tableName);
      const insertableColumns = targetColumns.filter(column => !column.generated);
      const verificationColumns = info.columns.some(column => column.generated === true)
        ? targetColumns : targetColumns.filter(column => !column.generated);
      const targetPrimaryKey = await getTargetPrimaryKey(client, schemaName, tableName);
      const rows = rowsToInsert.get(tableName);
      if (tableName !== 'schema_migrations') {
        for (const encoded of rows) {
          const row = decodeRow(encoded, info.columns);
          if (tableName === 'workshop_item_results') {
            const pinned = await client.query(
              `SELECT 1 FROM ${quoteIdentifier(schemaName)}.learning_sessions s
               JOIN ${quoteIdentifier(schemaName)}.workshop_assignments a
                 ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
               WHERE s.tenant_id=$1 AND s.id=$2 AND s.workshop_version_number=$3 AND a.workshop_id=$4`,
              [row.tenant_id, row.session_id, row.version_number, row.workshop_id]
            );
            if (!pinned.rowCount) throw new Error(`Prerequisito de versión fijada no restaurado para workshop_item_results: ${JSON.stringify({ tenant: row.tenant_id, session: row.session_id, version: row.version_number, workshop: row.workshop_id })}`);
          }
          const columns = insertableColumns.map(column => column.name);
          const values = insertableColumns.map(column => sqlValue(row[column.name], column));
          const insertColumns = columns.map(quoteIdentifier).join(', ');
          const placeholders = columns.map((_, index) => `$${index + 1}`).join(', ');
          const override = insertableColumns.some(column => column.identity) ? ' OVERRIDING SYSTEM VALUE' : '';
          await client.query(
            `INSERT INTO ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)} (${insertColumns})${override} VALUES (${placeholders})`,
            values
          );
        }
      }
      const actualRows = await tableRows(client, schemaName, tableName, verificationColumns, targetPrimaryKey);
      const actualBytes = Buffer.from(JSON.stringify(actualRows, null, 2), 'utf8');
      const contentMatches = tableName === 'schema_migrations'
        ? migrationLedgerDigest(actualRows) === migrationLedgerDigest(tableData.get(tableName).rows)
        : digest(actualBytes) === info.sha256;
      if (actualRows.length !== info.count || !contentMatches) {
        throw new Error(`Verificación posrestauración fallida para ${tableName}: conteo o checksum distinto (esperado ${info.count}/${info.sha256}; real ${actualRows.length}/${digest(actualBytes)}).`);
      }
      await resetSequences(client, schemaName, tableName, insertableColumns);
      restored.tables[tableName] = actualRows.length;
      restored.totalRows += actualRows.length;
      restored.verifiedRows += actualRows.length;
    }

    if (bootstrap && bootstrap.tgenabled !== 'D') {
      const enabled = bootstrap.tgenabled === 'A' ? 'ENABLE ALWAYS' : bootstrap.tgenabled === 'R' ? 'ENABLE REPLICA' : 'ENABLE';
      await client.query(`ALTER TABLE ${quoteIdentifier(schemaName)}.subjects ${enabled} TRIGGER trg_subject_default_tutor_profile`);
    }
    await installStagedBlobs(staged, installed);
    commitAttempted = true;
    await client.query('COMMIT');
    transactionOpen = false;
    committed = true;
    console.log(`[restore] Verificadas ${restored.verifiedRows} filas en ${Object.keys(restored.tables).length} tablas y ${restored.blobs} blobs.`);
    return restored;
  } catch (error) {
    if (commitAttempted && !/^[0-9A-Z]{5}$/.test(String(error.code || ''))) {
      commitOutcomeUnknown = true;
      error.message = `${error.message}; resultado de COMMIT indeterminado: se conservan blobs recién instalados para evitar referencias rotas; verifique destino antes de reintentar.`;
    }
    if (transactionOpen && client) await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    await cleanupStaged(staged, installed, committed || commitOutcomeUnknown);
    if (client) client.release();
    await pool.end();
  }
}

if (require.main === module) {
  const manifest = process.argv[2];
  const targetDb = process.argv[3] || process.env.DATABASE_URL;
  const schemaName = process.argv[4];
  const blobDir = process.argv[5];
  if (!manifest || !targetDb) {
    console.error('Uso: node ops/restore.cjs <manifiesto-v2> <TARGET_DATABASE_URL> [TARGET_SCHEMA] [TARGET_BLOB_DIR]');
    process.exit(1);
  }
  restoreBackup(manifest, targetDb, { schemaName, blobDir }).then(() => console.log('[restore] Restauración completada.')).catch(error => {
    console.error('[restore] Error:', error);
    process.exit(1);
  });
}

module.exports = { restoreBackup };
