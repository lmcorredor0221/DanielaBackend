-- AP-01: base aditiva para el administrador global de plataforma.
-- En el harness cada esquema test_* recibe un esquema de control hermano, limpiado por el harness.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  migration_role text := current_user;
BEGIN
  control_schema := CASE WHEN app_schema = 'public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format('CREATE SCHEMA IF NOT EXISTS %I', control_schema);
  EXECUTE format('REVOKE ALL ON SCHEMA %I FROM PUBLIC, app_rw', control_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON TABLES FROM PUBLIC, app_rw', migration_role, control_schema);
  EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON SEQUENCES FROM PUBLIC, app_rw', migration_role, control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.principals (
      id VARCHAR(64) PRIMARY KEY,
      username VARCHAR(80) NOT NULL,
      display_name VARCHAR(160) NOT NULL,
      role VARCHAR(32) NOT NULL DEFAULT 'platform_admin' CHECK (role = 'platform_admin'),
      status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','INACTIVE','LOCKED')),
      credential_version INTEGER NOT NULL DEFAULT 1 CHECK (credential_version > 0),
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    )
  $ddl$, control_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS principals_username_ci_uq ON %I.principals (lower(username))', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.identities (
      id VARCHAR(64) PRIMARY KEY,
      principal_id VARCHAR(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      provider_type VARCHAR(16) NOT NULL CHECK (provider_type IN ('LOCAL','OIDC')),
      issuer TEXT,
      provider_subject TEXT,
      password_hash VARCHAR(255),
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      CHECK (
        (provider_type = 'LOCAL' AND issuer IS NULL AND provider_subject IS NULL AND password_hash IS NOT NULL)
        OR (provider_type = 'OIDC' AND issuer IS NOT NULL AND provider_subject IS NOT NULL AND password_hash IS NULL)
      )
    )
  $ddl$, control_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS one_local_identity_per_principal_uq ON %I.identities(principal_id) WHERE provider_type = ''LOCAL''', control_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS oidc_issuer_subject_uq ON %I.identities(issuer, provider_subject) WHERE provider_type = ''OIDC''', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.sessions (
      id VARCHAR(64) PRIMARY KEY,
      principal_id VARCHAR(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      family_id VARCHAR(64) NOT NULL,
      refresh_token_hash VARCHAR(128) NOT NULL UNIQUE,
      expires_at BIGINT NOT NULL,
      revoked BOOLEAN NOT NULL DEFAULT FALSE,
      auth_time BIGINT NOT NULL,
      credential_version INTEGER NOT NULL CHECK (credential_version > 0),
      created_at BIGINT NOT NULL
    )
  $ddl$, control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS platform_sessions_principal_active_idx ON %I.sessions(principal_id, expires_at) WHERE revoked = FALSE', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.admin_invitations (
      id VARCHAR(64) PRIMARY KEY,
      tenant_id VARCHAR(64) NOT NULL REFERENCES %2$I.tenants(id) ON DELETE RESTRICT,
      user_id VARCHAR(64) NOT NULL,
      purpose VARCHAR(24) NOT NULL CHECK (purpose IN ('INITIAL_ADMIN','ADMIN_RECOVERY')),
      delivery_channel VARCHAR(16) NOT NULL DEFAULT 'LOCAL_LINK' CHECK (delivery_channel IN ('LOCAL_LINK','EMAIL')),
      token_hash VARCHAR(128) NOT NULL UNIQUE,
      expires_at BIGINT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
      status VARCHAR(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','REVOKED','EXPIRED')),
      actor_id VARCHAR(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      created_at BIGINT NOT NULL,
      consumed_at BIGINT,
      FOREIGN KEY (tenant_id, user_id) REFERENCES %2$I.users(tenant_id, id) ON DELETE RESTRICT
    )
  $ddl$, control_schema, app_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS one_pending_admin_invitation_per_user_uq ON %I.admin_invitations(tenant_id,user_id) WHERE status = ''PENDING''', control_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.operations (
      id VARCHAR(64) PRIMARY KEY,
      actor_id VARCHAR(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      action VARCHAR(96) NOT NULL,
      target_tenant_id VARCHAR(64) REFERENCES %2$I.tenants(id) ON DELETE RESTRICT,
      idempotency_key VARCHAR(128) NOT NULL,
      request_hash VARCHAR(64) NOT NULL,
      status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','COMPLETED','FAILED')),
      result JSONB NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      UNIQUE (actor_id, action, idempotency_key)
    )
  $ddl$, control_schema, app_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.audit_events (
      id VARCHAR(64) PRIMARY KEY,
      actor_id VARCHAR(64) NOT NULL REFERENCES %1$I.principals(id) ON DELETE RESTRICT,
      action VARCHAR(128) NOT NULL,
      target_tenant_id VARCHAR(64) REFERENCES %2$I.tenants(id) ON DELETE RESTRICT,
      entity VARCHAR(96) NOT NULL,
      entity_id VARCHAR(64) NOT NULL,
      outcome VARCHAR(16) NOT NULL CHECK (outcome IN ('SUCCESS','DENIED','FAILED')),
      reason TEXT,
      correlation_id VARCHAR(64) NOT NULL,
      metadata JSONB NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL
    )
  $ddl$, control_schema, app_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS platform_audit_target_time_idx ON %I.audit_events(target_tenant_id,created_at DESC)', control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS platform_audit_actor_time_idx ON %I.audit_events(actor_id,created_at DESC)', control_schema);

  EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM PUBLIC, app_rw', control_schema);
  EXECUTE format('REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM PUBLIC, app_rw', control_schema);
END $$;

-- El dominio/host propio es opcional para una institución en el entorno local.
ALTER TABLE tenants ALTER COLUMN domain SET DEFAULT '';
ALTER TABLE tenants ADD COLUMN IF NOT EXISTS control_version INTEGER NOT NULL DEFAULT 1;
ALTER TABLE tenants ADD CONSTRAINT tenants_status_platform_check
  CHECK (status IN ('PROVISIONING','ACTIVE','PILOT','SUSPENDED','ARCHIVED')) NOT VALID;
ALTER TABLE tenants VALIDATE CONSTRAINT tenants_status_platform_check;

-- El administrador institucional solo ve su institución y actualiza los campos delegados.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON tenants;
CREATE POLICY tenant_isolation ON tenants
  USING (id = current_setting('app.tenant_id', true))
  WITH CHECK (id = current_setting('app.tenant_id', true));
REVOKE INSERT, UPDATE, DELETE ON tenants FROM app_rw;
GRANT SELECT ON tenants TO app_rw;
GRANT UPDATE (name, domain, data_protection_mode, zero_data_retention, branding, regional, updated_at)
  ON tenants TO app_rw;

COMMENT ON COLUMN tenants.control_version IS 'Versión optimista para cambios administrativos institucionales y de plataforma.';
