import type pg from 'pg';

export interface InstitutionalRuntimeRoleStatus {
  roleExists: boolean;
  roleCanLogin: boolean;
  isSuperuser: boolean;
  bypassesRls: boolean;
  canCreateDatabase: boolean;
  canCreateRole: boolean;
  canReplicate: boolean;
  isAppRwMember: boolean;
  isControlPlaneMember: boolean;
  canWriteTenantAiConfig: boolean;
  canWriteAuthProvider: boolean;
  canCreateInCurrentSchema: boolean;
  canCreateInCurrentDatabase: boolean;
  currentRoleMatchesSession: boolean;
}

export async function inspectInstitutionalRuntimeRole(pool: pg.Pool): Promise<InstitutionalRuntimeRoleStatus> {
  const result = await pool.query<InstitutionalRuntimeRoleStatus>(`
    SELECT
      (role.rolname IS NOT NULL) AS "roleExists",
      COALESCE(role.rolcanlogin, FALSE) AS "roleCanLogin",
      COALESCE(role.rolsuper, TRUE) AS "isSuperuser",
      COALESCE(role.rolbypassrls, TRUE) AS "bypassesRls",
      COALESCE(role.rolcreatedb, TRUE) AS "canCreateDatabase",
      COALESCE(role.rolcreaterole, TRUE) AS "canCreateRole",
      COALESCE(role.rolreplication, TRUE) AS "canReplicate",
      COALESCE((SELECT pg_has_role(session_user, app_role.oid, 'MEMBER')
        FROM pg_roles app_role WHERE app_role.rolname = 'app_rw'), FALSE) AS "isAppRwMember",
      COALESCE((SELECT bool_or(pg_has_role(session_user, control_role.oid, 'MEMBER'))
        FROM pg_roles control_role
        WHERE control_role.rolname IN ('platform_runtime','platform_rw','platform_provisioner')), FALSE) AS "isControlPlaneMember",
      COALESCE((
        SELECT has_any_column_privilege(session_user, relation, 'INSERT')
            OR has_any_column_privilege(session_user, relation, 'UPDATE')
            OR has_table_privilege(session_user, relation, 'DELETE')
        FROM (SELECT to_regclass(format('%I.%I',current_schema(),'tenant_ai_configs')) AS relation) target
      ), TRUE) AS "canWriteTenantAiConfig",
      COALESCE((
        SELECT has_any_column_privilege(session_user, relation, 'INSERT')
            OR has_any_column_privilege(session_user, relation, 'UPDATE')
            OR has_table_privilege(session_user, relation, 'DELETE')
        FROM (SELECT to_regclass(format('%I.%I',current_schema(),'auth_providers')) AS relation) target
      ), TRUE) AS "canWriteAuthProvider",
      has_schema_privilege(session_user, current_schema(), 'CREATE') AS "canCreateInCurrentSchema",
      has_database_privilege(session_user, current_database(), 'CREATE') AS "canCreateInCurrentDatabase",
      (current_user = session_user) AS "currentRoleMatchesSession"
    FROM (SELECT rolname,rolcanlogin,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication
      FROM pg_roles WHERE rolname=session_user) role;
  `);
  return result.rows[0] || {
    roleExists: false, roleCanLogin: false, isSuperuser: true, bypassesRls: true,
    canCreateDatabase: true, canCreateRole: true, canReplicate: true, isAppRwMember: false,
    isControlPlaneMember: true, canWriteTenantAiConfig: true, canWriteAuthProvider: true,
    canCreateInCurrentSchema: true, canCreateInCurrentDatabase: true,
    currentRoleMatchesSession: false
  };
}

export async function assertInstitutionalRuntimeRole(pool: pg.Pool): Promise<InstitutionalRuntimeRoleStatus> {
  const status = await inspectInstitutionalRuntimeRole(pool);
  const allowed = status.roleExists && status.roleCanLogin && !status.isSuperuser && !status.bypassesRls
    && !status.canCreateDatabase && !status.canCreateRole && !status.canReplicate && status.isAppRwMember
    && !status.isControlPlaneMember && !status.canCreateInCurrentSchema && !status.canCreateInCurrentDatabase
    && !status.canWriteTenantAiConfig && !status.canWriteAuthProvider
    && status.currentRoleMatchesSession;
  if (!allowed) {
    throw Object.assign(new Error('INSTITUTIONAL_DB_ROLE_INVALID'), { code: 'INSTITUTIONAL_DB_ROLE_INVALID' });
  }
  return status;
}
