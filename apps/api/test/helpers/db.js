import crypto from 'node:crypto';
import pg from 'pg';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const migrationsDir = path.resolve(__dirname, '../../../../db/migrations');

const FORBIDDEN_WORKING_DB = 'plataforma_pedagogica';

/**
 * Verifica si una URL corresponde a una base de datos desechable de pruebas.
 */
export function isDisposableDatabase(connectionString) {
  if (!connectionString || typeof connectionString !== 'string') return false;
  try {
    const parsed = new URL(connectionString);
    const dbName = decodeURIComponent((parsed.pathname || '').replace(/^\//, '')).toLowerCase();
    if (!dbName || dbName === FORBIDDEN_WORKING_DB.toLowerCase()) return false;
    if (parsed.hash) return false;
    const queryKeys = [...parsed.searchParams.keys()];
    if (queryKeys.length && (queryKeys.length !== 1 || queryKeys[0] !== 'options')) return false;
    if (queryKeys.length === 1) {
      const options = parsed.searchParams.getAll('options');
      if (options.length !== 1 || !/^-c\s+search_path=test_[a-z0-9_]+,public$/i.test(options[0] || '')) return false;
    }
    // La bandera solo selecciona una URL de prueba; nunca convierte un nombre arbitrario
    // en desechable. El destino debe declararlo en el nombre y no puede ser la BD de trabajo.
    return /(test|disposable|isolated)/i.test(dbName);
  } catch {
    return false;
  }
}

/**
 * Exige estrictamente que la base de datos sea desechable antes de ejecutar cualquier SQL.
 * Falla antes de conectar si el destino es la base de datos de trabajo o no es desechable.
 */
export function assertDisposableDatabase(connectionString) {
  if (!connectionString) {
    throw new Error(
      'SEGURIDAD DE PRUEBAS: Destino no definido. Se requiere TEST_DATABASE_URL identificada como desechable.'
    );
  }

  if (!isDisposableDatabase(connectionString)) {
    let targetName = 'desconocida';
    try {
      const parsed = new URL(connectionString);
      targetName = (parsed.pathname || '').replace(/^\//, '');
    } catch {}

    throw new Error(
      `SEGURIDAD DE PRUEBAS: Operación bloqueada antes de SQL. ` +
      `La base de datos de destino "${targetName}" no está identificada como desechable. ` +
      `Cero writes permitidos en la base de datos de trabajo (${FORBIDDEN_WORKING_DB}).`
    );
  }
}

/**
 * SQL integration fixtures may connect only to the exact loopback database
 * assigned by BL-04. A disposable-looking database name alone is insufficient:
 * the persistent PostgreSQL service on port 5432 must never be reached.
 */
export function assertIsolatedTestTarget(connectionString, expectedUrl = process.env.TEST_DATABASE_URL) {
  if (!expectedUrl || connectionString !== expectedUrl || process.env.DATABASE_URL !== expectedUrl) {
    throw new Error('SEGURIDAD DE PRUEBAS: DATABASE_URL, TEST_DATABASE_URL y el destino SQL deben ser idénticos.');
  }
  assertDisposableDatabase(connectionString);
  let parsed;
  try { parsed = new URL(connectionString); }
  catch { throw new Error('SEGURIDAD DE PRUEBAS: TEST_DATABASE_URL debe ser una URL PostgreSQL válida.'); }
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(parsed.port || 5432);
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)
      || !['127.0.0.1', 'localhost', '::1'].includes(host)) {
    throw new Error('SEGURIDAD DE PRUEBAS: PostgreSQL debe estar limitado a loopback.');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535 || port === 5432) {
    throw new Error('SEGURIDAD DE PRUEBAS: el puerto PostgreSQL debe ser temporal y distinto de 5432.');
  }
  return connectionString;
}

/**
 * Obtiene la URL de la base de datos desechable para pruebas.
 */
export function getTestDatabaseUrl() {
  const url = process.env.TEST_DATABASE_URL ||
    (process.env.IS_DISPOSABLE_TEST_DB === 'true' ? process.env.DATABASE_URL : null);

  return assertIsolatedTestTarget(url);
}

/**
 * Ejecuta una prueba sobre un esquema efímero aislado dentro de la BD desechable.
 * Garantiza limpieza total de recursos y falla antes de SQL si la BD no es desechable.
 */
export async function withTestDb(fn, options = {}) {
  const testUrl = options.testUrl || process.env.TEST_DATABASE_URL;

  // Validación estricta antes de cualquier intento de conexión o consulta SQL
  assertIsolatedTestTarget(testUrl);

  const schemaName = `test_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const platformSchemaName = `${schemaName}_platform_control`;
  const authAccessSchemaName = `${schemaName}_auth_access`;
  const rootClient = new pg.Client({ connectionString: testUrl });

  try {
    await rootClient.connect();
  } catch (err) {
    throw new Error(`[test:db] No fue posible conectar a PostgreSQL de prueba: ${err.message}`);
  }

  // 1. Crear esquema efímero aislado para la prueba
  await rootClient.query(`CREATE SCHEMA "${schemaName}";`);

  // 2. Conectar pool con search_path fijado al esquema efímero
  const pool = new pg.Pool({
    connectionString: testUrl,
    options: `-c search_path=${schemaName},public`,
    max: 10
  });

  try {
    // Aplicar migraciones sobre el esquema de prueba si se solicita o por defecto
    if (options.migrate !== false && fs.existsSync(migrationsDir)) {
      const files = fs.readdirSync(migrationsDir).filter(f => f.endsWith('.sql')).sort();
      for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
        await pool.query(sql);
      }
    }

    // Ejecutar la prueba pasando pool y metadatos de aislamiento
    await fn(pool, { schemaName, platformSchemaName, testUrl });
    return { skipped: false, schemaName };
  } finally {
    await pool.end();
    try {
      // La migración de plataforma crea un esquema hermano para que los tests
      // nunca compartan datos globales del plano de control.
      await rootClient.query(`DROP SCHEMA IF EXISTS "${platformSchemaName}" CASCADE;`);
      // PA04 crea un namespace auxiliar independiente para los límites durables.
      // El nombre deriva del schema efímero validado, nunca de entrada del test.
      await rootClient.query(`DROP SCHEMA IF EXISTS "${authAccessSchemaName}" CASCADE;`);
      // Eliminar el esquema efímero en cascada garantizando limpieza total
      await rootClient.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE;`);
    } catch {
      // Ignorar fallo secundario de drop
    }
    await rootClient.end();
  }
}
