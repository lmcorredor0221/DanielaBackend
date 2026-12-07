import crypto from 'node:crypto';
import pg from 'pg';
import { withTestDb } from './db.js';
import { assertE2EDatabaseTarget } from '../../../../e2e/fixtures/database-safety.js';
import { installE2ENetworkGuard } from '../../../../e2e/fixtures/network-safety.js';

const FIXTURE_ENV = [
  'NODE_ENV', 'SUPPRESS_LISTEN', 'AI_MODE', 'DATABASE_URL', 'TEST_DATABASE_URL',
  'IS_DISPOSABLE_TEST_DB', 'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY',
  'SMTP_HOST', 'SMTP_URL', 'MAIL_HOST', 'MAIL_USER', 'MAIL_PASSWORD', 'SENDGRID_API_KEY'
];

function scopedDatabaseUrl(databaseUrl, schemaName) {
  const url = new URL(databaseUrl);
  url.searchParams.set('options', `-c search_path=${schemaName},public`);
  return url.href;
}

function closeServer(server) {
  if (!server?.listening) return Promise.resolve();
  return new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

/**
 * Runs a multi-tenant integration fixture inside a disposable schema. The API
 * pool is scoped to that same schema; cleanup deletes only the unique tenants
 * created by this invocation before withTestDb drops the schema.
 */
export async function withMtFixture(run) {
  const testDatabaseUrl = process.env.TEST_DATABASE_URL;
  const configuredDatabaseUrl = process.env.DATABASE_URL;
  // Fail before withTestDb can connect or execute SQL if the URLs diverge.
  assertE2EDatabaseTarget(testDatabaseUrl, configuredDatabaseUrl);

  const previousEnv = new Map(FIXTURE_ENV.map(key => [key, process.env[key]]));
  let cleanup = null;
  let value;

  try {
    const lifecycle = await withTestDb(async (fixturePool, { schemaName }) => {
      const suffix = crypto.randomBytes(8).toString('hex');
      const now = Date.now();

      process.env.NODE_ENV = 'test';
      process.env.SUPPRESS_LISTEN = 'true';
      process.env.AI_MODE = 'simulated';
      process.env.DATABASE_URL = scopedDatabaseUrl(testDatabaseUrl, schemaName);
      process.env.TEST_DATABASE_URL = testDatabaseUrl;
      process.env.IS_DISPOSABLE_TEST_DB = 'true';
      // Provider integrations stay disabled. Roster import must not send mail.
      process.env.DEEPSEEK_API_KEY = '';
      process.env.OPENAI_API_KEY = '';
      process.env.GEMINI_API_KEY = '';
      for (const key of ['SMTP_HOST', 'SMTP_URL', 'MAIL_HOST', 'MAIL_USER', 'MAIL_PASSWORD', 'SENDGRID_API_KEY']) process.env[key] = '';
      installE2ENetworkGuard();

      // Import only after the API URL points at this fixture's isolated schema.
      const [serverModule, poolModule, tokenModule, sessionModule, tenantModule, userModule, tenantContextModule] = await Promise.all([
        import('../../dist/server.js'),
        import('../../dist/db/pool.js'),
        import('../../dist/security/tokens.js'),
        import('../../dist/security/sessions.js'),
        import('../../dist/infrastructure/pg/tenant.repo.js'),
        import('../../dist/infrastructure/pg/user.repo.js'),
        import('../../dist/db/tenant-context.js')
      ]);

      const { app } = serverModule;
      const apiPool = poolModule.getDbPool();
      const { PgTenantRepository } = tenantModule;
      const { PgUserRepository } = userModule;
      const { signAccessToken } = tokenModule;
      const { createSession } = sessionModule;
      const { withTenant } = tenantContextModule;

      const tenantA = `mt_a_${suffix}`;
      const tenantB = `mt_b_${suffix}`;
      const tenantRepo = new PgTenantRepository(apiPool);
      const userRepo = new PgUserRepository(apiPool);
      const tenantFields = (id, slug, name, domain) => ({
        id, slug, name, domain, dataProtectionMode: 'MINORS_STRICT_LEY1581',
        zeroDataRetention: true, status: 'ACTIVE', branding: {}, regional: {},
        createdAt: now, updatedAt: now
      });

      await tenantRepo.save(tenantFields(tenantA, `mt-a-${suffix}`, 'MT Tenant A', 'mt-a.test'));
      await tenantRepo.save(tenantFields(tenantB, `mt-b-${suffix}`, 'MT Tenant B', 'mt-b.test'));

      const actors = {
        adminA: { id: `usr_mta_${suffix}`, tenantId: tenantA, email: `admin-${suffix}@mt-a.test`, role: 'admin' },
        teacherA: { id: `usr_mtt_${suffix}`, tenantId: tenantA, email: `teacher-${suffix}@mt-a.test`, role: 'docente' },
        studentA: { id: `usr_mts_${suffix}`, tenantId: tenantA, email: `student-${suffix}@mt-a.test`, role: 'estudiante' },
        adminB: { id: `usr_mtb_${suffix}`, tenantId: tenantB, email: `admin-${suffix}@mt-b.test`, role: 'admin' }
      };

      for (const [key, actor] of Object.entries(actors)) {
        await userRepo.save({
          ...actor,
          name: `MT Fixture ${key}`,
          provider: 'local',
          status: 'ACTIVE',
          createdAt: now
        });
      }

      const academic = {
        facultyA: `fac_mta_${suffix}`,
        periodA1: `per_mta1_${suffix}`,
        periodA2: `per_mta2_${suffix}`,
        periodB1: `per_mtb1_${suffix}`,
        subjectA: `sub_mta_${suffix}`,
        sectionA: `sec_mta_${suffix}`,
        subjectCode: `MTS${suffix.slice(0, 8)}`,
        sectionCode: 'MT Group A'
      };
      await withTenant(apiPool, tenantA, async client => {
        await client.query('INSERT INTO faculties (id,tenant_id,name,code) VALUES ($1,$2,$3,$4)', [academic.facultyA, tenantA, 'MT Faculty A', `MTA${suffix.slice(0, 8)}`]);
        await client.query(
          'INSERT INTO academic_periods (id,tenant_id,name,current,start_date,end_date) VALUES ($1,$2,$3,TRUE,$4,$5),($6,$2,$7,FALSE,$4,$5)',
          [academic.periodA1, tenantA, 'MT current period', now - 86_400_000, now + 86_400_000, academic.periodA2, 'MT next period']
        );
        await client.query(
          'INSERT INTO subjects (id,tenant_id,faculty_id,code,name,credits) VALUES ($1,$2,$3,$4,$5,3)',
          [academic.subjectA, tenantA, academic.facultyA, academic.subjectCode, 'MT Import Subject']
        );
        await client.query(
          'INSERT INTO class_sections (id,tenant_id,subject_id,period_id,group_name,schedule) VALUES ($1,$2,$3,$4,$5,$6)',
          [academic.sectionA, tenantA, academic.subjectA, academic.periodA1, academic.sectionCode, '[]']
        );
      });
      await withTenant(apiPool, tenantB, client => client.query(
        'INSERT INTO academic_periods (id,tenant_id,name,current,start_date,end_date) VALUES ($1,$2,$3,TRUE,$4,$5)',
        [academic.periodB1, tenantB, 'MT B period', now - 86_400_000, now + 86_400_000]
      ));

      const sessions = {};
      const tokens = {};
      for (const key of Object.keys(actors)) {
        const actor = actors[key];
        sessions[key] = await createSession(apiPool, {
          tenantId: actor.tenantId,
          userId: actor.id,
          authMethod: 'LOCAL',
          authPolicyVersion: 1
        });
        tokens[key] = await signAccessToken({
          sub: actor.id,
          tid: actor.tenantId,
          role: actor.role,
          email: actor.email,
          sid: sessions[key].session.id
        });
      }

      const server = (await import('node:http')).default.createServer(app);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });

      const roleSnapshot = await fixturePool.query(`
        SELECT current_database() AS database_name, current_schema() AS schema_name,
               session_user AS session_user, current_user AS current_user,
               pg_get_userbyid((SELECT nspowner FROM pg_namespace WHERE nspname=current_schema())) AS schema_owner,
               (SELECT rolcanlogin FROM pg_roles WHERE rolname=session_user) AS session_user_can_login,
               (SELECT rolsuper FROM pg_roles WHERE rolname=session_user) AS session_user_superuser,
               (SELECT rolbypassrls FROM pg_roles WHERE rolname=session_user) AS session_user_bypass_rls,
               (SELECT rolcreatedb FROM pg_roles WHERE rolname=session_user) AS session_user_can_create_database,
               (SELECT rolcreaterole FROM pg_roles WHERE rolname=session_user) AS session_user_can_create_role,
               pg_has_role(session_user, 'app_rw', 'MEMBER') AS app_rw_member,
               pg_has_role(session_user, 'platform_rw', 'MEMBER') AS platform_rw_member,
               pg_has_role(session_user, 'platform_provisioner', 'MEMBER') AS platform_provisioner_member
      `);
      const roleDefinitions = await fixturePool.query(`
        SELECT rolname,rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole
          FROM pg_roles WHERE rolname=ANY($1::text[]) ORDER BY rolname
      `, [['app_rw', 'platform_rw', 'platform_provisioner']]);
      const fixture = {
        apiPool,
        baseUrl: `http://127.0.0.1:${server.address().port}`,
        clock: Object.freeze({ now: () => now }),
        tenants: { A: tenantA, B: tenantB },
        actors,
        tokens,
        sessions,
        academic,
        roleSnapshot: { ...roleSnapshot.rows[0], roleDefinitions: roleDefinitions.rows },
        schemaName,
        assertTenantContext: (tenantId, callback) => withTenant(apiPool, tenantId, callback),
        setFixtureTenantStatus: async (tenantId, status) => {
          if (![tenantA, tenantB].includes(tenantId)) throw new Error('Fixture tenant status update is out of scope.');
          if (!['ACTIVE', 'SUSPENDED'].includes(status)) throw new Error('Unsupported fixture tenant status.');
          await fixturePool.query('UPDATE tenants SET status=$2 WHERE id=$1', [tenantId, status]);
        }
      };

      try {
        value = await run(fixture);
      } finally {
        await closeServer(server);
        await poolModule.closeDbPool();
        const removed = await fixturePool.query('DELETE FROM tenants WHERE id = ANY($1::varchar[]) RETURNING id', [[tenantA, tenantB]]);
        const residuals = {};
        for (const tenantId of [tenantA, tenantB]) {
          residuals[tenantId] = await withTenant(fixturePool, tenantId, async client => {
            const result = await client.query(`
              SELECT
                (SELECT count(*)::int FROM users WHERE tenant_id=$1) AS users,
                (SELECT count(*)::int FROM academic_periods WHERE tenant_id=$1) AS periods,
                (SELECT count(*)::int FROM auth_sessions WHERE tenant_id=$1) AS auth_sessions,
                (SELECT count(*)::int FROM faculties WHERE tenant_id=$1) AS faculties,
                (SELECT count(*)::int FROM subjects WHERE tenant_id=$1) AS subjects,
                (SELECT count(*)::int FROM class_sections WHERE tenant_id=$1) AS class_sections
            `, [tenantId]);
            return result.rows[0];
          });
        }
        cleanup = {
          deletedFixtureTenants: removed.rowCount,
          residuals,
          schemaScoped: true,
          schemaName,
          roleSnapshot: { ...roleSnapshot.rows[0], roleDefinitions: roleDefinitions.rows }
        };
      }
    });

    const baseClient = new pg.Client({ connectionString: testDatabaseUrl });
    try {
      await baseClient.connect();
      const schemaResult = await baseClient.query('SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname=$1) AS exists', [lifecycle.schemaName]);
      cleanup.schemaDropped = !schemaResult.rows[0].exists;
    } finally {
      await baseClient.end();
    }
    if (!cleanup.schemaDropped) throw new Error('MT fixture cleanup: el esquema efímero continúa presente después del teardown.');
  } finally {
    for (const [key, value] of previousEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  return { value, cleanup };
}
