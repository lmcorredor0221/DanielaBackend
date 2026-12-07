-- AP-09-04: persist one-time OIDC flows across API instances and scope identities
-- to the exact tenant/provider/issuer/subject tuple.
DO $$
DECLARE app_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER TABLE %I.auth_identities ADD COLUMN IF NOT EXISTS auth_provider_id varchar(64)',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_identities ADD COLUMN IF NOT EXISTS issuer_url text',app_schema);

  IF EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_identities',app_schema)::regclass AND conname='uq_identities_provider') THEN
    EXECUTE format('ALTER TABLE %I.auth_identities DROP CONSTRAINT uq_identities_provider',app_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_identities',app_schema)::regclass AND conname='auth_identities_provider_tenant_fk') THEN
    EXECUTE format('ALTER TABLE %I.auth_identities ADD CONSTRAINT auth_identities_provider_tenant_fk FOREIGN KEY (tenant_id,auth_provider_id) REFERENCES %I.auth_providers(tenant_id,id) ON DELETE RESTRICT NOT VALID',app_schema,app_schema);
    EXECUTE format('ALTER TABLE %I.auth_identities VALIDATE CONSTRAINT auth_identities_provider_tenant_fk',app_schema);
  END IF;
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS auth_identity_local_subject_uq ON %I.auth_identities(tenant_id,provider_user_id) WHERE provider_type=''LOCAL''',app_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS auth_identity_oidc_issuer_subject_uq ON %I.auth_identities(tenant_id,auth_provider_id,issuer_url,provider_user_id) WHERE provider_type=''OIDC'' AND auth_provider_id IS NOT NULL AND issuer_url IS NOT NULL',app_schema);

  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.oidc_login_flows (
      tenant_id varchar(64) NOT NULL,
      state_hash char(64) NOT NULL,
      auth_provider_id varchar(64) NOT NULL,
      issuer_url text NOT NULL,
      client_id varchar(255) NOT NULL,
      redirect_uri text NOT NULL,
      nonce varchar(255) NOT NULL,
      pkce_verifier_encrypted text NOT NULL,
      auth_policy_version integer NOT NULL CHECK(auth_policy_version>0),
      auth_provider_config_version integer NOT NULL CHECK(auth_provider_config_version>0),
      expires_at bigint NOT NULL,
      consumed_at bigint,
      created_at bigint NOT NULL,
      PRIMARY KEY(tenant_id,state_hash),
      CONSTRAINT oidc_login_flows_provider_fk FOREIGN KEY(tenant_id,auth_provider_id)
        REFERENCES %1$I.auth_providers(tenant_id,id) ON DELETE CASCADE,
      CONSTRAINT oidc_login_flows_state_hash_check CHECK(state_hash ~ '^[0-9a-f]{64}$')
    )
  $ddl$,app_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS oidc_login_flows_expiry_idx ON %I.oidc_login_flows(tenant_id,expires_at)',app_schema);
  EXECUTE format('ALTER TABLE %I.oidc_login_flows ENABLE ROW LEVEL SECURITY',app_schema);
  EXECUTE format('ALTER TABLE %I.oidc_login_flows FORCE ROW LEVEL SECURITY',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS oidc_login_flows_tenant_scope ON %I.oidc_login_flows',app_schema);
  EXECUTE format('CREATE POLICY oidc_login_flows_tenant_scope ON %I.oidc_login_flows FOR ALL TO app_rw USING(tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''app.tenant_id'',true))',app_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I.oidc_login_flows TO app_rw',app_schema);
END $$;
