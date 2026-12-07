-- AP-09-03 follow-up: bind OIDC session provenance to a provider of the same tenant.
DO $$
DECLARE app_schema text := current_schema();
BEGIN
  -- Historical OIDC sessions without a selected provider cannot be proven to
  -- match the current policy; fail closed until the user authenticates again.
  EXECUTE format('UPDATE %I.auth_sessions SET auth_method=''LEGACY'' WHERE auth_method=''OIDC'' AND auth_provider_id IS NULL',app_schema);

  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_sessions',app_schema)::regclass AND conname='auth_sessions_auth_provider_check') THEN
    EXECUTE format('ALTER TABLE %I.auth_sessions ADD CONSTRAINT auth_sessions_auth_provider_check CHECK (auth_method<>''OIDC'' OR auth_provider_id IS NOT NULL) NOT VALID',app_schema);
    EXECUTE format('ALTER TABLE %I.auth_sessions VALIDATE CONSTRAINT auth_sessions_auth_provider_check',app_schema);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_sessions',app_schema)::regclass AND conname='auth_sessions_auth_provider_fk') THEN
    EXECUTE format('ALTER TABLE %I.auth_sessions ADD CONSTRAINT auth_sessions_auth_provider_fk FOREIGN KEY (tenant_id,auth_provider_id) REFERENCES %I.auth_providers(tenant_id,id) ON DELETE RESTRICT NOT VALID',app_schema,app_schema);
    EXECUTE format('ALTER TABLE %I.auth_sessions VALIDATE CONSTRAINT auth_sessions_auth_provider_fk',app_schema);
  END IF;
  EXECUTE format('CREATE INDEX IF NOT EXISTS auth_sessions_auth_policy_idx ON %I.auth_sessions(tenant_id,auth_method,auth_provider_id,revoked,expires_at)',app_schema);
END $$;
