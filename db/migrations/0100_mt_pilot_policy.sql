-- PA02: persist the PoC access overlay without changing existing LOCAL/OIDC policy.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') THEN
    RAISE EXCEPTION 'PA02 requires platform_provisioner, platform_rw and app_rw';
  END IF;

  EXECUTE format('ALTER TABLE %I.tenant_auth_policies ADD COLUMN IF NOT EXISTS poc_access jsonb NOT NULL DEFAULT %L::jsonb',
    control_schema,'{"enabled":false,"startsAt":null,"endsAt":null,"channels":[],"allowInstitutionalHandoff":false}');
  EXECUTE format('ALTER TABLE %I.tenant_auth_policies ADD COLUMN IF NOT EXISTS poc_access_version integer NOT NULL DEFAULT 1',control_schema);
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=control_schema AND t.relname='tenant_auth_policies' AND c.conname='tenant_auth_policies_poc_access_version_check'
  ) THEN
    EXECUTE format('ALTER TABLE %I.tenant_auth_policies ADD CONSTRAINT tenant_auth_policies_poc_access_version_check CHECK (poc_access_version>0) NOT VALID',control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_auth_policies VALIDATE CONSTRAINT tenant_auth_policies_poc_access_version_check',control_schema);
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=control_schema AND t.relname='tenant_auth_policies' AND c.conname='tenant_auth_policies_poc_access_shape_check'
  ) THEN
    EXECUTE format($constraint$
      ALTER TABLE %1$I.tenant_auth_policies ADD CONSTRAINT tenant_auth_policies_poc_access_shape_check CHECK (
        CASE WHEN jsonb_typeof(poc_access)='object' THEN
          poc_access ?& ARRAY['enabled','startsAt','endsAt','channels','allowInstitutionalHandoff'] AND
          poc_access-ARRAY['enabled','startsAt','endsAt','channels','allowInstitutionalHandoff']='{}'::jsonb
        ELSE FALSE END AND
        jsonb_typeof(poc_access->'enabled')='boolean' AND
        jsonb_typeof(poc_access->'channels')='array' AND
        jsonb_typeof(poc_access->'allowInstitutionalHandoff')='boolean' AND
        ((jsonb_typeof(poc_access->'startsAt')='null' AND jsonb_typeof(poc_access->'endsAt')='null') OR
         (jsonb_typeof(poc_access->'startsAt')='string' AND jsonb_typeof(poc_access->'endsAt')='string')) AND
        ((poc_access->>'enabled')<>'true' OR
          (jsonb_typeof(poc_access->'startsAt')='string' AND jsonb_typeof(poc_access->'endsAt')='string')) AND
        (jsonb_typeof(poc_access->'startsAt')='null' OR
          CASE WHEN (poc_access->>'startsAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$'
                 AND (poc_access->>'endsAt') ~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$'
               THEN (poc_access->>'endsAt')::timestamptz > (poc_access->>'startsAt')::timestamptz AND
                    (poc_access->>'endsAt')::timestamptz <= (poc_access->>'startsAt')::timestamptz + interval '180 days'
               ELSE FALSE END)
      ) NOT VALID
    $constraint$,control_schema);
    EXECUTE format('ALTER TABLE %I.tenant_auth_policies VALIDATE CONSTRAINT tenant_auth_policies_poc_access_shape_check',control_schema);
  END IF;

  EXECUTE format('ALTER TABLE %I.auth_sessions ADD COLUMN IF NOT EXISTS proof_channel varchar(24)',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_sessions ADD COLUMN IF NOT EXISTS poc_policy_version integer',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_sessions ADD COLUMN IF NOT EXISTS absolute_expires_at bigint',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_sessions DROP CONSTRAINT IF EXISTS auth_sessions_auth_method_check',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_sessions ADD CONSTRAINT auth_sessions_auth_method_check CHECK (auth_method IN (''LOCAL'',''OIDC'',''DEMO'',''LEGACY'',''POC_ACCESS'')) NOT VALID',app_schema);
  EXECUTE format('ALTER TABLE %I.auth_sessions VALIDATE CONSTRAINT auth_sessions_auth_method_check',app_schema);
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conrelid=format('%I.auth_sessions',app_schema)::regclass AND conname='auth_sessions_poc_access_provenance_check'
  ) THEN
    EXECUTE format($constraint$
      ALTER TABLE %1$I.auth_sessions ADD CONSTRAINT auth_sessions_poc_access_provenance_check CHECK (
        (auth_method='POC_ACCESS' AND proof_channel IS NOT NULL AND proof_channel IN ('EMAIL_OTP','EMAIL_LINK','ADMIN_HANDOFF') AND
          poc_policy_version IS NOT NULL AND poc_policy_version>0 AND absolute_expires_at IS NOT NULL AND
          absolute_expires_at>created_at AND expires_at<=absolute_expires_at) OR
        (auth_method<>'POC_ACCESS' AND proof_channel IS NULL AND poc_policy_version IS NULL AND absolute_expires_at IS NULL)
      ) NOT VALID
    $constraint$,app_schema);
    EXECUTE format('ALTER TABLE %I.auth_sessions VALIDATE CONSTRAINT auth_sessions_poc_access_provenance_check',app_schema);
  END IF;
  EXECUTE format('CREATE INDEX IF NOT EXISTS auth_sessions_poc_access_policy_idx ON %I.auth_sessions(tenant_id,poc_policy_version,proof_channel,revoked,expires_at) WHERE auth_method=''POC_ACCESS''',app_schema);

  -- Runtime reads one tenant policy under a shared row lock; PA03 consumes the new fields.
  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.app_tenant_auth_policy()
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I,%1$I AS $body$
    DECLARE tenant_key text; r record;
    BEGIN
      tenant_key:=nullif(current_setting('app.tenant_id',true),'');
      IF tenant_key IS NULL THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='TENANT_CONTEXT_REQUIRED'; END IF;
      SELECT tenant_id,mode,provider_id,version,updated_at,poc_access,poc_access_version INTO r
        FROM %2$I.tenant_auth_policies WHERE tenant_id=tenant_key FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      RETURN jsonb_build_object('status','OK','tenantId',r.tenant_id,'mode',r.mode,
        'providerId',r.provider_id,'version',r.version,'updatedAt',r.updated_at,
        'pocAccess',r.poc_access,'pocAccessVersion',r.poc_access_version);
    END $body$
  $function$,app_schema,control_schema);
  EXECUTE format('ALTER FUNCTION %I.app_tenant_auth_policy() OWNER TO platform_provisioner',app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.app_tenant_auth_policy() FROM PUBLIC,platform_rw',app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.app_tenant_auth_policy() TO app_rw',app_schema);

  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_auth_settings(p_actor_id text,p_tenant_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE policy_row record; providers jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE'; END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO policy_row FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',ap.tenant_id,'id',ap.id,'version',ap.config_version,'name',ap.name,
        'type','OIDC','clientId',ap.client_id,'issuer',ap.issuer_url,'domainRestriction',coalesce(ap.domain_restriction,''),
        'defaultRole',ap.default_role,'enabled',ap.enabled,'credentialConfigured',coalesce(ap.client_secret_encrypted,'')<>'',
        'validationStatus',ap.validation_status,'updatedAt',ap.updated_at) ORDER BY ap.created_at,ap.id),'[]'::jsonb)
        INTO providers FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND upper(ap.type)='OIDC';
      RETURN jsonb_build_object('status','OK','policy',jsonb_build_object('tenantId',policy_row.tenant_id,'version',policy_row.version,
        'mode',policy_row.mode,'providerId',policy_row.provider_id,'updatedAt',policy_row.updated_at,
        'pocAccess',policy_row.poc_access,'pocAccessVersion',policy_row.poc_access_version),'providers',providers);
    END $body$
  $function$,control_schema,app_schema);

  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_auth_policy(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_mode text,p_provider_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE r record; next_version integer; revoked_count integer:=0; now_at timestamptz:=to_timestamp(p_now/1000.0);
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_mode NOT IN ('LOCAL','LOCAL_AND_OIDC','OIDC') OR
         (p_mode='LOCAL' AND p_provider_id IS NOT NULL) OR (p_mode<>'LOCAL' AND p_provider_id IS NULL) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_POLICY';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      PERFORM pg_advisory_xact_lock(hashtextextended('tenant-auth-policy:'||p_tenant_id,0));
      SELECT * INTO r FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF r.version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.version); END IF;
      IF p_mode<>'LOCAL' AND NOT EXISTS (
        SELECT 1 FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND ap.id=p_provider_id
          AND upper(ap.type)='OIDC' AND ap.enabled=TRUE AND ap.validation_status='VALID'
          AND coalesce(ap.client_secret_encrypted,'')<>''
      ) THEN RETURN jsonb_build_object('status','PROVIDER_NOT_VALIDATED'); END IF;
      IF p_mode='OIDC' AND NOT EXISTS (
        SELECT 1 FROM %2$I.auth_sessions s JOIN %2$I.users u ON u.tenant_id=s.tenant_id AND u.id=s.user_id
         WHERE s.tenant_id=p_tenant_id AND s.auth_method='OIDC' AND s.auth_provider_id=p_provider_id
           AND s.auth_policy_version=r.version AND s.revoked=FALSE AND s.expires_at>p_now
           AND u.status='ACTIVE' AND lower(u.role)='admin'
      ) THEN RETURN jsonb_build_object('status','OIDC_ADMIN_LOGIN_REQUIRED','version',r.version); END IF;
      next_version:=r.version+1;
      UPDATE %1$I.tenant_auth_policies SET mode=p_mode,provider_id=p_provider_id,version=next_version,
        updated_by_platform_id=p_actor_id,updated_at=p_now WHERE tenant_id=p_tenant_id;
      UPDATE %2$I.auth_sessions s SET revoked=TRUE
       WHERE s.tenant_id=p_tenant_id AND s.revoked=FALSE AND NOT (
         (p_mode='LOCAL' AND s.auth_method IN ('LOCAL','DEMO')) OR
         (p_mode='LOCAL_AND_OIDC' AND (s.auth_method IN ('LOCAL','DEMO') OR
           (s.auth_method='OIDC' AND (s.auth_provider_id IS NULL OR s.auth_provider_id=p_provider_id)))) OR
         (p_mode='OIDC' AND s.auth_method='OIDC' AND s.auth_provider_id=p_provider_id) OR
         (s.auth_method='POC_ACCESS' AND s.poc_policy_version=r.poc_access_version AND
           s.absolute_expires_at>p_now AND s.expires_at>p_now AND
           coalesce((r.poc_access->>'enabled')::boolean,FALSE) AND
           (r.poc_access->>'startsAt')::timestamptz<=now_at AND (r.poc_access->>'endsAt')::timestamptz>now_at AND
           ((s.proof_channel IN ('EMAIL_OTP','EMAIL_LINK') AND r.poc_access->'channels' ? s.proof_channel) OR
            (s.proof_channel='ADMIN_HANDOFF' AND coalesce((r.poc_access->>'allowInstitutionalHandoff')::boolean,FALSE))) AND
           EXISTS (SELECT 1 FROM %2$I.users u WHERE u.tenant_id=s.tenant_id AND u.id=s.user_id AND u.status='ACTIVE' AND lower(u.role) IN ('docente','estudiante')))
       );
      GET DIAGNOSTICS revoked_count=ROW_COUNT;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-policy:'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_POLICY_UPDATED',p_tenant_id,'tenant_auth_policy',p_tenant_id,'SUCCESS',
        'auth-policy-'||md5(p_tenant_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'mode',p_mode,'providerId',p_provider_id,'pocAccessVersion',r.poc_access_version,'revokedSessions',revoked_count),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'version',next_version,'mode',p_mode,
        'providerId',p_provider_id,'updatedAt',p_now,'pocAccess',r.poc_access,'pocAccessVersion',r.poc_access_version,
        'revokedSessions',revoked_count);
    END $body$
  $function$,control_schema,app_schema);

  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.platform_update_tenant_poc_access_policy(
      p_actor_id text,p_tenant_id text,p_expected_version integer,p_poc_access jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE r record; next_version integer; next_poc_version integer; revoked_count integer:=0;
      start_text text; end_text text; start_at timestamptz; end_at timestamptz; channel_text text; seen_channels text[]:='{}';
      enabled_value boolean; handoff_value boolean;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_poc_access IS NULL OR jsonb_typeof(p_poc_access)<>'object' THEN
        RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
      END IF;
      IF NOT (p_poc_access ?& ARRAY['enabled','startsAt','endsAt','channels','allowInstitutionalHandoff']) OR
         p_poc_access-ARRAY['enabled','startsAt','endsAt','channels','allowInstitutionalHandoff']<>'{}'::jsonb THEN
        RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
      END IF;
      IF jsonb_typeof(p_poc_access->'enabled')<>'boolean' OR jsonb_typeof(p_poc_access->'channels')<>'array' OR
         jsonb_typeof(p_poc_access->'allowInstitutionalHandoff')<>'boolean' OR
         jsonb_typeof(p_poc_access->'startsAt') NOT IN ('null','string') OR jsonb_typeof(p_poc_access->'endsAt') NOT IN ('null','string') THEN
        RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
      END IF;
      IF jsonb_array_length(p_poc_access->'channels')>2 THEN
        RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
      END IF;
      enabled_value:=(p_poc_access->>'enabled')::boolean;
      handoff_value:=(p_poc_access->>'allowInstitutionalHandoff')::boolean;
      start_text:=nullif(p_poc_access->>'startsAt',''); end_text:=nullif(p_poc_access->>'endsAt','');
      IF (start_text IS NULL)<>(end_text IS NULL) OR (enabled_value AND start_text IS NULL) OR
         (enabled_value AND jsonb_array_length(p_poc_access->'channels')=0 AND NOT handoff_value) THEN
        RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
      END IF;
      IF start_text IS NOT NULL THEN
        IF start_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' OR end_text !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$' THEN
          RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
        END IF;
        BEGIN start_at:=start_text::timestamptz; end_at:=end_text::timestamptz;
        EXCEPTION WHEN OTHERS THEN RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY'); END;
        IF end_at<=start_at OR end_at-start_at>interval '180 days' THEN RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY'); END IF;
      END IF;
      FOR channel_text IN SELECT jsonb_array_elements_text(p_poc_access->'channels') LOOP
        IF channel_text NOT IN ('EMAIL_OTP','EMAIL_LINK') OR channel_text=ANY(seen_channels) THEN
          RETURN jsonb_build_object('status','INVALID_POC_ACCESS_POLICY');
        END IF;
        seen_channels:=array_append(seen_channels,channel_text);
      END LOOP;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true); PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      PERFORM pg_advisory_xact_lock(hashtextextended('tenant-auth-policy:'||p_tenant_id,0));
      SELECT * INTO r FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF r.version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.version); END IF;
      IF r.poc_access=p_poc_access THEN
        RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'version',r.version,'mode',r.mode,
          'providerId',r.provider_id,'updatedAt',r.updated_at,'pocAccess',r.poc_access,
          'pocAccessVersion',r.poc_access_version,'revokedSessions',0);
      END IF;
      next_version:=r.version+1; next_poc_version:=r.poc_access_version+1;
      UPDATE %1$I.tenant_auth_policies SET poc_access=p_poc_access,poc_access_version=next_poc_version,
        version=next_version,updated_by_platform_id=p_actor_id,updated_at=p_now WHERE tenant_id=p_tenant_id;
      UPDATE %2$I.auth_sessions SET revoked=TRUE WHERE tenant_id=p_tenant_id AND auth_method='POC_ACCESS' AND revoked=FALSE;
      GET DIAGNOSTICS revoked_count=ROW_COUNT;
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':poc-access:'||next_poc_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_POC_ACCESS_POLICY_UPDATED',p_tenant_id,'tenant_auth_policy',p_tenant_id,'SUCCESS',
        'poc-access-'||md5(p_tenant_id||':'||next_poc_version::text),
        jsonb_build_object('version',next_version,'pocAccessVersion',next_poc_version,'before',r.poc_access,'after',p_poc_access,'revokedSessions',revoked_count),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'version',next_version,'mode',r.mode,
        'providerId',r.provider_id,'updatedAt',p_now,'pocAccess',p_poc_access,
        'pocAccessVersion',next_poc_version,'revokedSessions',revoked_count);
    END $body$
  $function$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_auth_settings(text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_update_tenant_poc_access_policy(text,text,integer,jsonb,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_update_tenant_poc_access_policy(text,text,integer,jsonb,bigint) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_auth_policy(text,text,integer,text,text,bigint) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_update_tenant_poc_access_policy(text,text,integer,jsonb,bigint) TO platform_rw',control_schema);
END $$;

DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format('COMMENT ON FUNCTION %I.platform_update_tenant_poc_access_policy(text,text,integer,jsonb,bigint) IS %L',
    control_schema,'PA02: superadministrador actualiza el overlay PoC tenant-scoped con CAS, auditoría y revocación sólo de sesiones piloto.');
END $$;
