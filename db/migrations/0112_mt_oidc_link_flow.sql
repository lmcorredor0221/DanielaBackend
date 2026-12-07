-- ID03a: pin an OIDC account-link invitation to one tenant provider and policy version.
-- Legacy unbound OIDC_LINK rows remain visible/revocable, but the link service rejects them.
DO $$
DECLARE app_schema text := current_schema();
BEGIN
  EXECUTE format('ALTER TABLE %I.user_access_invitations ADD COLUMN IF NOT EXISTS auth_provider_id varchar(64)',app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations ADD COLUMN IF NOT EXISTS auth_policy_version integer',app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations ADD COLUMN IF NOT EXISTS auth_provider_config_version integer',app_schema);

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     WHERE n.nspname=app_schema AND t.relname='user_access_invitations'
       AND c.conname='user_access_invitations_oidc_link_binding_check'
  ) THEN
    EXECUTE format($constraint$
      ALTER TABLE %1$I.user_access_invitations ADD CONSTRAINT user_access_invitations_oidc_link_binding_check CHECK (
        (purpose='OIDC_LINK' AND (
          (auth_provider_id IS NULL AND auth_policy_version IS NULL AND auth_provider_config_version IS NULL) OR
          (auth_provider_id IS NOT NULL AND auth_policy_version>0 AND auth_provider_config_version>0)
        )) OR
        (purpose<>'OIDC_LINK' AND auth_provider_id IS NULL AND auth_policy_version IS NULL AND auth_provider_config_version IS NULL)
      ) NOT VALID
    $constraint$,app_schema);
    EXECUTE format('ALTER TABLE %I.user_access_invitations VALIDATE CONSTRAINT user_access_invitations_oidc_link_binding_check',app_schema);
  END IF;

  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS user_access_invitations_tenant_id_provider_uq ON %I.user_access_invitations(tenant_id,id,auth_provider_id)',app_schema);

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     WHERE n.nspname=app_schema AND t.relname='user_access_invitations'
       AND c.conname='user_access_invitations_auth_provider_fk'
  ) THEN
    EXECUTE format('ALTER TABLE %I.user_access_invitations ADD CONSTRAINT user_access_invitations_auth_provider_fk FOREIGN KEY(tenant_id,auth_provider_id) REFERENCES %I.auth_providers(tenant_id,id) ON DELETE RESTRICT NOT VALID',app_schema,app_schema);
    EXECUTE format('ALTER TABLE %I.user_access_invitations VALIDATE CONSTRAINT user_access_invitations_auth_provider_fk',app_schema);
  END IF;

  EXECUTE format('COMMENT ON COLUMN %I.user_access_invitations.auth_provider_id IS %L',app_schema,'ID03a: provider fixed when an OIDC_LINK invitation is issued; NULL is legacy/unbound.');
  EXECUTE format('COMMENT ON COLUMN %I.user_access_invitations.auth_policy_version IS %L',app_schema,'ID03a: tenant auth policy version fixed at OIDC_LINK issuance.');
  EXECUTE format('COMMENT ON COLUMN %I.user_access_invitations.auth_provider_config_version IS %L',app_schema,'ID03a: provider config version fixed at OIDC_LINK issuance.');

  EXECUTE format('ALTER TABLE %I.oidc_login_flows ADD COLUMN IF NOT EXISTS link_invitation_id varchar(64)',app_schema);
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
     WHERE n.nspname=app_schema AND t.relname='oidc_login_flows'
       AND c.conname='oidc_login_flows_link_invitation_provider_fk'
  ) THEN
    EXECUTE format('ALTER TABLE %1$I.oidc_login_flows ADD CONSTRAINT oidc_login_flows_link_invitation_provider_fk FOREIGN KEY(tenant_id,link_invitation_id,auth_provider_id) REFERENCES %1$I.user_access_invitations(tenant_id,id,auth_provider_id) ON DELETE CASCADE NOT VALID',app_schema);
    EXECUTE format('ALTER TABLE %I.oidc_login_flows VALIDATE CONSTRAINT oidc_login_flows_link_invitation_provider_fk',app_schema);
  END IF;
  EXECUTE format('COMMENT ON COLUMN %I.oidc_login_flows.link_invitation_id IS %L',app_schema,'ID03a: non-null only for OIDC account-link flows; composite FK pins tenant and provider.');
  EXECUTE format('CREATE INDEX IF NOT EXISTS oidc_login_flows_link_invitation_idx ON %I.oidc_login_flows(tenant_id,link_invitation_id) WHERE link_invitation_id IS NOT NULL',app_schema);
END $$;
