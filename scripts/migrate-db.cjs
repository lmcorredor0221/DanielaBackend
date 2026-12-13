const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');

const MIGRATIONS_DIR = path.resolve(__dirname, '../db/migrations');
const ADVISORY_LOCK_ID = 849203847; // Clave fija para bloqueo transaccional de migraciones
// One reviewed, forward-only amendment changed 0133 after databases had
// recorded its original checksum. Accept only this exact old→current pair;
// every other migration checksum mismatch remains a hard failure.
const APPROVED_CHECKSUM_TRANSITIONS = Object.freeze({
  '0133_mt_institutional_outbox_dispatch': Object.freeze({
    recorded: 'a2af4d8260aebbd3cbc180228d40eae009d3cf707be38c48e1358ff542f110c7',
    current: 'abf36f36ea12a54d03accdab4411aacf481aba978408ed363d4474e2ca4ae196',
    reference: '0f8bb45'
  })
});

function calculateChecksum(content) {
  // Git/worktrees can materialize SQL as LF or CRLF. Normalize before hashing
  // so a platform line-ending conversion does not look like migration drift.
  const canonicalSql = content.replace(/\r\n/g, '\n').trim();
  return crypto.createHash('sha256').update(canonicalSql, 'utf8').digest('hex');
}

function isApprovedChecksumTransition(version, recorded, current) {
  const transition = APPROVED_CHECKSUM_TRANSITIONS[version];
  return Boolean(transition && transition.recorded === recorded && transition.current === current);
}

async function ensureMigrationTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version VARCHAR(64) PRIMARY KEY,
      checksum VARCHAR(64) NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

async function runMigrations(connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL, options = {}) {
  if (process.env.NODE_ENV === 'production' && !process.env.MIGRATION_DATABASE_URL) {
    throw new Error('En producción las migraciones requieren MIGRATION_DATABASE_URL separado del runtime.');
  }
  if (!connectionString) {
    throw new Error('DATABASE_URL no está definida en las variables de entorno.');
  }

  const migrationsDir = options.migrationsDir || MIGRATIONS_DIR;

  const client = new Client({ connectionString });
  await client.connect();

  try {
    // 1. Adquirir pg_advisory_lock
    console.log('[migrations] Adquiriendo bloqueo de migración (pg_advisory_lock)...');
    await client.query('SELECT pg_advisory_lock($1);', [ADVISORY_LOCK_ID]);

    await ensureMigrationTable(client);

    // 2. Leer migraciones aplicadas
    const appliedRes = await client.query('SELECT version, checksum FROM schema_migrations ORDER BY version ASC;');
    const appliedMap = new Map();
    appliedRes.rows.forEach(r => appliedMap.set(r.version, r.checksum));

    // 3. Leer archivos de migración en orden
    if (!fs.existsSync(migrationsDir)) {
      fs.mkdirSync(migrationsDir, { recursive: true });
    }

    const files = fs.readdirSync(migrationsDir)
      .filter(f => f.endsWith('.sql'))
      .sort();

    let appliedCount = 0;

    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      const filePath = path.join(migrationsDir, file);
      const sqlContent = fs.readFileSync(filePath, 'utf8');
      const checksum = calculateChecksum(sqlContent);

      if (appliedMap.has(version)) {
        const recordedChecksum = appliedMap.get(version);
        if (recordedChecksum !== checksum) {
          if (isApprovedChecksumTransition(version, recordedChecksum, checksum)) {
            console.warn(`[migrations] Aceptando checksum histórico aprobado para ${version} (${APPROVED_CHECKSUM_TRANSITIONS[version].reference}); el registro aplicado se conserva sin cambios.`);
            continue;
          }
          throw new Error(
            `[migrations] DISCREPANCIA DE CHECKSUM en la migración ${version}.\n` +
            `Registrado: ${recordedChecksum}\n` +
            `Actual:     ${checksum}\n` +
            `Las migraciones ya aplicadas son inmutables.`
          );
        }
        continue;
      }

      console.log(`[migrations] Aplicando migración: ${file}...`);
      await client.query('BEGIN');
      try {
        await client.query(sqlContent);
        await client.query(
          'INSERT INTO schema_migrations (version, checksum) VALUES ($1, $2);',
          [version, checksum]
        );
        await client.query('COMMIT');
        appliedCount++;
        console.log(`[migrations] ✅ Migración ${version} aplicada con éxito.`);
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`[migrations] Falló la migración ${file}: ${err.message}`);
      }
    }

    console.log(`[migrations] Listo. ${appliedCount} nuevas migraciones aplicadas.`);
    return { appliedCount, totalFiles: files.length };
  } finally {
    try {
      await client.query('SELECT pg_advisory_unlock($1);', [ADVISORY_LOCK_ID]);
    } catch {
      // Ignorar si se desconectó
    }
    await client.end();
  }
}

async function status(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error('DATABASE_URL no definida.');
  }

  const client = new Client({ connectionString });
  await client.connect();

  try {
    await ensureMigrationTable(client);
    const appliedRes = await client.query('SELECT version, checksum, applied_at FROM schema_migrations ORDER BY version ASC;');
    const appliedMap = new Map();
    appliedRes.rows.forEach(r => appliedMap.set(r.version, r));

    const files = fs.readdirSync(MIGRATIONS_DIR).filter(f => f.endsWith('.sql')).sort();
    console.log('=== ESTADO DE MIGRACIONES ===');
    for (const file of files) {
      const version = file.replace(/\.sql$/, '');
      const isApplied = appliedMap.has(version);
      const row = appliedMap.get(version);
      console.log(`${isApplied ? '✔ APLICADA' : '⏳ PENDIENTE'} | ${version} | ${isApplied ? row.applied_at.toISOString() : '-'}`);
    }
  } finally {
    await client.end();
  }
}

if (require.main === module) {
  require('dotenv').config();
  const cmd = process.argv[2] || 'up';
  if (cmd === 'status') {
    status().catch(err => {
      console.error(err.message);
      process.exit(1);
    });
  } else {
    runMigrations().catch(err => {
      console.error(err.message);
      process.exit(1);
    });
  }
}

module.exports = {
  runMigrations,
  status,
  calculateChecksum,
  isApprovedChecksumTransition
};
