-- ID02b: institutional one-time invitations. The raw bearer is never stored.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  EXECUTE format($ddl$
    CREATE TABLE %1$I.user_access_invitations (
      id varchar(64) NOT NULL,
      tenant_id varchar(64) NOT NULL REFERENCES %1$I.tenants(id) ON DELETE CASCADE,
      user_id varchar(64) NOT NULL,
      purpose varchar(24) NOT NULL CHECK (purpose IN ('LOCAL_SETUP','OIDC_LINK')),
      token_hash varchar(64) NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
      status varchar(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONSUMED','REVOKED','EXPIRED')),
      created_by varchar(64) NOT NULL,
      revoked_by varchar(64),
      created_at bigint NOT NULL,
      updated_at bigint NOT NULL,
      expires_at bigint NOT NULL,
      consumed_at bigint,
      revoked_at bigint,
      PRIMARY KEY (tenant_id,id),
      CONSTRAINT user_access_invitation_user_fk FOREIGN KEY (tenant_id,user_id)
        REFERENCES %1$I.users(tenant_id,id) ON DELETE CASCADE,
      CONSTRAINT user_access_invitation_expiry_check CHECK (expires_at > created_at),
      CONSTRAINT user_access_invitation_consumption_check CHECK ((status='CONSUMED') = (consumed_at IS NOT NULL)),
      CONSTRAINT user_access_invitation_revocation_check CHECK ((status='REVOKED') = (revoked_at IS NOT NULL))
    )
  $ddl$, app_schema);

  EXECUTE format('CREATE UNIQUE INDEX user_access_invitation_token_hash_uq ON %I.user_access_invitations(token_hash)', app_schema);
  EXECUTE format('CREATE UNIQUE INDEX user_access_invitation_pending_uq ON %I.user_access_invitations(tenant_id,user_id,purpose) WHERE status=''PENDING''', app_schema);
  EXECUTE format('CREATE INDEX user_access_invitation_user_history_idx ON %I.user_access_invitations(tenant_id,user_id,created_at DESC)', app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations ENABLE ROW LEVEL SECURITY', app_schema);
  EXECUTE format('ALTER TABLE %I.user_access_invitations FORCE ROW LEVEL SECURITY', app_schema);
  EXECUTE format('CREATE POLICY user_access_invitation_tenant_scope ON %I.user_access_invitations USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))', app_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON %I.user_access_invitations TO app_rw', app_schema);
  EXECUTE format('REVOKE DELETE ON %I.user_access_invitations FROM app_rw', app_schema);

  EXECUTE format($fn$
    CREATE FUNCTION %1$I.tenant_auth_purpose_allowed(p_tenant_id text,p_purpose text)
    RETURNS boolean LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE v_mode text;
    BEGIN
      IF p_tenant_id IS NULL OR p_tenant_id IS DISTINCT FROM current_setting('app.tenant_id',true) THEN
        RETURN FALSE;
      END IF;
      SELECT mode INTO v_mode FROM %2$I.tenant_auth_policies WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN FALSE; END IF;
      IF p_purpose='LOCAL_SETUP' THEN RETURN v_mode IN ('LOCAL','LOCAL_AND_OIDC'); END IF;
      IF p_purpose='OIDC_LINK' THEN RETURN v_mode IN ('LOCAL_AND_OIDC','OIDC'); END IF;
      RETURN FALSE;
    END
    $body$
  $fn$, app_schema, control_schema);
  EXECUTE format('ALTER FUNCTION %I.tenant_auth_purpose_allowed(text,text) OWNER TO platform_provisioner', app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.tenant_auth_purpose_allowed(text,text) FROM PUBLIC,platform_rw,app_rw', app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.tenant_auth_purpose_allowed(text,text) TO app_rw', app_schema);
END $$;
