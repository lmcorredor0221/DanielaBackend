-- ID01b: persist explicit, tenant-scoped external identity claim policies.
-- Existing providers remain GENERIC_OIDC; no provider is inferred from its name or issuer.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') THEN
    RAISE EXCEPTION 'ID01b requires platform_provisioner, platform_rw and app_rw';
  END IF;

  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS provider_kind text NOT NULL DEFAULT %L', app_schema, 'GENERIC_OIDC');
  EXECUTE format('ALTER TABLE %I.auth_providers ADD COLUMN IF NOT EXISTS claims_policy jsonb NOT NULL DEFAULT %L::jsonb',
    app_schema, '{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}');

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint c JOIN pg_class t ON t.oid=c.conrelid JOIN pg_namespace n ON n.oid=t.relnamespace
    WHERE n.nspname=app_schema AND t.relname='auth_providers' AND c.conname='auth_providers_claims_policy_shape_check'
  ) THEN
    EXECUTE format($constraint$
      ALTER TABLE %1$I.auth_providers ADD CONSTRAINT auth_providers_claims_policy_shape_check CHECK (
        provider_kind IN ('GENERIC_OIDC','ENTRA','GOOGLE_WORKSPACE') AND jsonb_typeof(claims_policy)='object' AND
        CASE provider_kind
          WHEN 'GENERIC_OIDC' THEN
            claims_policy->>'providerKind'='GENERIC_OIDC' AND claims_policy->>'jitMode' IN ('DISABLED','VERIFIED_EMAIL') AND
            claims_policy - ARRAY['providerKind','jitMode'] = '{}'::jsonb
          WHEN 'ENTRA' THEN
            claims_policy->>'providerKind'='ENTRA' AND claims_policy->>'jitMode'='DISABLED' AND
            claims_policy - ARRAY['providerKind','jitMode','allowedDirectoryIds'] = '{}'::jsonb AND
            CASE WHEN jsonb_typeof(claims_policy->'allowedDirectoryIds')='array'
              THEN jsonb_array_length(claims_policy->'allowedDirectoryIds') BETWEEN 1 AND 100 ELSE false END
          WHEN 'GOOGLE_WORKSPACE' THEN
            claims_policy->>'providerKind'='GOOGLE_WORKSPACE' AND claims_policy->>'jitMode'='DISABLED' AND
            claims_policy - ARRAY['providerKind','jitMode','allowedHostedDomains'] = '{}'::jsonb AND
            CASE WHEN jsonb_typeof(claims_policy->'allowedHostedDomains')='array'
              THEN jsonb_array_length(claims_policy->'allowedHostedDomains') BETWEEN 1 AND 100 ELSE false END
          ELSE false
        END
      ) NOT VALID
    $constraint$, app_schema);
    EXECUTE format('ALTER TABLE %I.auth_providers VALIDATE CONSTRAINT auth_providers_claims_policy_shape_check', app_schema);
  END IF;

  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.platform_read_tenant_auth_settings(p_actor_id text,p_tenant_id text)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE policy_row record; providers jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN
        RETURN jsonb_build_object('status','NOT_FOUND');
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO policy_row FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      SELECT coalesce(jsonb_agg(jsonb_build_object('tenantId',ap.tenant_id,'id',ap.id,'version',ap.config_version,'name',ap.name,
        'type','OIDC','providerKind',ap.provider_kind,'claimsPolicy',ap.claims_policy,'clientId',ap.client_id,'issuer',ap.issuer_url,
        'domainRestriction',coalesce(ap.domain_restriction,''),'defaultRole',ap.default_role,'enabled',ap.enabled,
        'credentialConfigured',coalesce(ap.client_secret_encrypted,'')<>'','validationStatus',ap.validation_status,'updatedAt',ap.updated_at)
        ORDER BY ap.created_at,ap.id),'[]'::jsonb)
        INTO providers FROM %2$I.auth_providers ap WHERE ap.tenant_id=p_tenant_id AND upper(ap.type)='OIDC';
      RETURN jsonb_build_object('status','OK','policy',jsonb_build_object('tenantId',policy_row.tenant_id,'version',policy_row.version,
        'mode',policy_row.mode,'providerId',policy_row.provider_id,'updatedAt',policy_row.updated_at,
        'pocAccess',policy_row.poc_access,'pocAccessVersion',policy_row.poc_access_version),'providers',providers);
    END $body$
  $function$,control_schema,app_schema);

  EXECUTE format($function$
    CREATE OR REPLACE FUNCTION %1$I.platform_upsert_tenant_auth_provider(
      p_actor_id text,p_tenant_id text,p_provider_id text,p_expected_version integer,p_provider jsonb,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I AS $body$
    DECLARE r record; next_version integer; action text; secret_value text; fields jsonb;
      identity_kind text; identity_policy jsonb; directory_value text; hosted_domain text; provider_exists boolean;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %1$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501',MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      IF p_expected_version<0 OR jsonb_typeof(p_provider)<>'object' OR
         p_provider - ARRAY['name','client_id','issuer_url','domain_restriction','default_role','enabled','secret_action','secret_encrypted','provider_kind','claims_policy'] <> '{}'::jsonb THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_PATCH';
      END IF;
      IF (p_provider ? 'provider_kind') <> (p_provider ? 'claims_policy') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INCOMPLETE_AUTH_CLAIMS_POLICY';
      END IF;
      IF p_provider->>'name' IS NULL OR p_provider->>'client_id' IS NULL OR p_provider->>'issuer_url' IS NULL OR
         coalesce(p_provider->>'default_role','') NOT IN ('estudiante','docente') OR coalesce(jsonb_typeof(p_provider->'enabled'),'')<>'boolean' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_FIELDS';
      END IF;
      IF NOT ((p_provider->>'issuer_url') ~ '^https://[^[:space:]]+$' OR
        (p_provider->>'issuer_url') ~ '^http://(localhost|127\.0\.0\.1|\[::1\])(:[0-9]+)?(/[^[:space:]]*)?$') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_PROVIDER_ISSUER';
      END IF;
      action:=p_provider->>'secret_action';
      IF coalesce(action,'') NOT IN ('preserve','replace','clear') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_SECRET_ACTION';
      END IF;
      secret_value:=p_provider->>'secret_encrypted';
      IF action='replace' AND (secret_value IS NULL OR secret_value !~ '^v[0-9]+:[0-9a-fA-F]{24}:[0-9a-fA-F]{32}:[0-9a-fA-F]*$') THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_SECRET_MUST_BE_ENCRYPTED';
      END IF;
      IF action<>'replace' AND p_provider ? 'secret_encrypted' THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='UNEXPECTED_AUTH_SECRET';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM %2$I.tenants WHERE id=p_tenant_id) THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      PERFORM pg_advisory_xact_lock(hashtextextended('tenant-auth-provider:'||p_tenant_id||':'||p_provider_id,0));
      SELECT * INTO r FROM %2$I.auth_providers WHERE tenant_id=p_tenant_id AND id=p_provider_id FOR UPDATE;
      provider_exists:=FOUND;
      IF p_provider ? 'provider_kind' THEN
        identity_kind:=p_provider->>'provider_kind'; identity_policy:=p_provider->'claims_policy';
      ELSE
        identity_kind:=coalesce(r.provider_kind,'GENERIC_OIDC');
        identity_policy:=coalesce(r.claims_policy,'{"providerKind":"GENERIC_OIDC","jitMode":"VERIFIED_EMAIL"}'::jsonb);
      END IF;
      IF identity_kind NOT IN ('GENERIC_OIDC','ENTRA','GOOGLE_WORKSPACE') OR jsonb_typeof(identity_policy)<>'object' OR
         identity_policy->>'providerKind' IS DISTINCT FROM identity_kind THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUTH_CLAIMS_POLICY';
      END IF;
      IF identity_kind='GENERIC_OIDC' THEN
        IF identity_policy->>'jitMode' NOT IN ('DISABLED','VERIFIED_EMAIL') OR
           identity_policy - ARRAY['providerKind','jitMode'] <> '{}'::jsonb THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_GENERIC_OIDC_POLICY';
        END IF;
      ELSIF identity_kind='ENTRA' THEN
        IF identity_policy->>'jitMode'<>'DISABLED' OR identity_policy - ARRAY['providerKind','jitMode','allowedDirectoryIds'] <> '{}'::jsonb OR
           jsonb_typeof(identity_policy->'allowedDirectoryIds')<>'array' OR
           jsonb_array_length(identity_policy->'allowedDirectoryIds') NOT BETWEEN 1 AND 100 THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_ENTRA_CLAIMS_POLICY';
        END IF;
        FOR directory_value IN SELECT jsonb_array_elements_text(identity_policy->'allowedDirectoryIds') LOOP
          IF directory_value !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_ENTRA_DIRECTORY_ID';
          END IF;
        END LOOP;
      ELSE
        IF identity_policy->>'jitMode'<>'DISABLED' OR identity_policy - ARRAY['providerKind','jitMode','allowedHostedDomains'] <> '{}'::jsonb OR
           jsonb_typeof(identity_policy->'allowedHostedDomains')<>'array' OR
           jsonb_array_length(identity_policy->'allowedHostedDomains') NOT BETWEEN 1 AND 100 THEN
          RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_GOOGLE_WORKSPACE_CLAIMS_POLICY';
        END IF;
        FOR hosted_domain IN SELECT jsonb_array_elements_text(identity_policy->'allowedHostedDomains') LOOP
          IF hosted_domain<>lower(hosted_domain) OR hosted_domain !~ '^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$' THEN
            RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_GOOGLE_WORKSPACE_HOSTED_DOMAIN';
          END IF;
        END LOOP;
      END IF;
      IF provider_exists THEN
        IF upper(r.type)<>'OIDC' THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='AUTH_PROVIDER_TYPE_IMMUTABLE'; END IF;
        IF r.config_version<>p_expected_version THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',r.config_version); END IF;
        next_version:=r.config_version+1;
        UPDATE %2$I.auth_providers SET name=p_provider->>'name',enabled=(p_provider->>'enabled')::boolean,connected=FALSE,
          client_id=p_provider->>'client_id',client_secret_encrypted=CASE action WHEN 'replace' THEN secret_value WHEN 'clear' THEN NULL ELSE client_secret_encrypted END,
          issuer_url=p_provider->>'issuer_url',domain_restriction=nullif(p_provider->>'domain_restriction',''),default_role=p_provider->>'default_role',
          provider_kind=identity_kind,claims_policy=identity_policy,config_version=next_version,updated_by_platform_id=p_actor_id,
          updated_at=p_now,validation_status='NOT_VALIDATED',validated_at=NULL
        WHERE tenant_id=p_tenant_id AND id=p_provider_id RETURNING * INTO r;
      ELSE
        IF p_expected_version<>0 THEN RETURN jsonb_build_object('status','VERSION_CONFLICT','version',0); END IF;
        IF action='preserve' OR action='clear' THEN secret_value:=NULL; END IF;
        next_version:=1;
        INSERT INTO %2$I.auth_providers(id,tenant_id,name,type,enabled,connected,client_id,client_secret_encrypted,issuer_url,domain_restriction,default_role,
          created_at,updated_at,provider_kind,claims_policy,config_version,updated_by_platform_id,validation_status,validated_at)
        VALUES(p_provider_id,p_tenant_id,p_provider->>'name','OIDC',(p_provider->>'enabled')::boolean,FALSE,p_provider->>'client_id',secret_value,
          p_provider->>'issuer_url',nullif(p_provider->>'domain_restriction',''),p_provider->>'default_role',p_now,p_now,identity_kind,identity_policy,
          next_version,p_actor_id,'NOT_VALIDATED',NULL) RETURNING * INTO r;
      END IF;
      SELECT coalesce(jsonb_agg(k ORDER BY k),'[]'::jsonb) INTO fields FROM jsonb_object_keys(p_provider) AS keys(k);
      INSERT INTO %1$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
      VALUES('paud_'||md5(p_tenant_id||':auth-provider:'||p_provider_id||':'||next_version::text||':'||p_now::text),p_actor_id,'AUTHENTICATED_PRINCIPAL',
        'TENANT_AUTH_PROVIDER_UPDATED',p_tenant_id,'auth_provider',p_provider_id,'SUCCESS','auth-provider-'||md5(p_tenant_id||':'||p_provider_id||':'||next_version::text),
        jsonb_build_object('version',next_version,'fields',fields,'secretValuesRecorded',false),p_now);
      RETURN jsonb_build_object('status','UPDATED','tenantId',p_tenant_id,'id',r.id,'version',r.config_version,'enabled',r.enabled,'validationStatus',r.validation_status);
    END $body$
  $function$,control_schema,app_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_read_tenant_auth_settings(text,text) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) FROM PUBLIC,app_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_read_tenant_auth_settings(text,text) TO platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_upsert_tenant_auth_provider(text,text,text,integer,jsonb,bigint) TO platform_rw',control_schema);
END $$;
