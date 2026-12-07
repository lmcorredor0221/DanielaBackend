-- AP-11-UX-01: safe, bounded institutional status summary for the platform catalog.
-- Credential values and academic records are never returned by this capability.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'AP-11-UX-01 requiere el rol de capacidad platform_provisioner';
  END IF;

  -- These read policies are restricted to the non-login SECURITY DEFINER owner.
  -- The catalog exposes only provider/credential-presence and access status.
  EXECUTE format('DROP POLICY IF EXISTS platform_catalog_summary_read ON %I.tenant_ai_configs',app_schema);
  EXECUTE format('CREATE POLICY platform_catalog_summary_read ON %I.tenant_ai_configs FOR SELECT TO platform_provisioner USING (true)',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_catalog_summary_read ON %I.auth_providers',app_schema);
  EXECUTE format('CREATE POLICY platform_catalog_summary_read ON %I.auth_providers FOR SELECT TO platform_provisioner USING (true)',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_catalog_summary_read ON %I.tenant_auth_policies',control_schema);
  EXECUTE format('CREATE POLICY platform_catalog_summary_read ON %I.tenant_auth_policies FOR SELECT TO platform_provisioner USING (true)',control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenant_catalog(
      p_tenant_id text DEFAULT NULL, p_status text DEFAULT NULL, p_search text DEFAULT NULL,
      p_limit integer DEFAULT 50, p_offset integer DEFAULT 0
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF p_limit < 1 OR p_limit > 100 OR p_offset < 0 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_PAGE'; END IF;
      IF p_status IS NOT NULL AND p_status NOT IN ('PROVISIONING','ACTIVE','PILOT','SUSPENDED','ARCHIVED') THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_TENANT_STATUS';
      END IF;
      IF p_search IS NOT NULL AND length(p_search) > 100 THEN RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_SEARCH'; END IF;
      SELECT COALESCE(jsonb_agg(item ORDER BY created_at DESC, id), '[]'::jsonb) INTO result
      FROM (
        SELECT t.created_at, t.id,
          jsonb_build_object(
            'id',t.id,'slug',t.slug,'name',t.name,'domain',t.domain,'status',t.status,
            'dataProtectionMode',t.data_protection_mode,'zeroDataRetention',t.zero_data_retention,
            'branding',t.branding,'regional',t.regional,'controlVersion',t.control_version,
            'createdAt',t.created_at,'updatedAt',t.updated_at,
            'initialAdmin',CASE WHEN a.id IS NULL THEN NULL ELSE jsonb_build_object('id',a.id,'login',a.email,'name',a.name,'status',a.status) END,
            'invitationStatus',inv.status,'invitationExpiresAt',inv.expires_at,
            'aiSummary',CASE WHEN ai.tenant_id IS NULL THEN jsonb_build_object('status','NOT_CONFIGURED') ELSE jsonb_build_object(
              'status',CASE WHEN cred.configured THEN 'CREDENTIAL_CONFIGURED' ELSE 'CREDENTIAL_MISSING' END,
              'provider',ai.active_provider,'model',CASE ai.active_provider WHEN 'deepseek' THEN ai.deepseek_model WHEN 'openai' THEN ai.openai_model WHEN 'gemini' THEN ai.gemini_model ELSE NULL END,
              'credentialConfigured',cred.configured) END,
            'accessSummary',jsonb_build_object(
              'mode',coalesce(auth.mode,'LOCAL'),
              'providerStatus',CASE WHEN auth.mode='LOCAL' OR auth.provider_id IS NULL THEN 'NOT_REQUIRED' ELSE coalesce(ap.validation_status,'UNKNOWN') END,
              'configured',CASE WHEN auth.mode='LOCAL' THEN true WHEN auth.provider_id IS NOT NULL THEN coalesce(ap.enabled,false) AND coalesce(ap.validation_status,'UNKNOWN')='VALID' ELSE false END)
          ) AS item
        FROM %2$I.tenants t
        LEFT JOIN LATERAL (
          SELECT u.id,u.email,u.name,u.status FROM %2$I.users u
          WHERE u.tenant_id=t.id AND u.role='admin'
          ORDER BY u.created_at ASC,u.id ASC LIMIT 1
        ) a ON true
        LEFT JOIN LATERAL (
          SELECT i.status,i.expires_at FROM %1$I.admin_invitations i
          WHERE i.tenant_id=t.id AND i.purpose='INITIAL_ADMIN'
          ORDER BY i.created_at DESC,i.version DESC LIMIT 1
        ) inv ON true
        LEFT JOIN %2$I.tenant_ai_configs ai ON ai.tenant_id=t.id
        LEFT JOIN LATERAL (
          SELECT CASE ai.active_provider
            WHEN 'deepseek' THEN coalesce(ai.deepseek_api_key_enc,'')<>''
            WHEN 'openai' THEN coalesce(ai.openai_api_key_enc,'')<>''
            WHEN 'gemini' THEN coalesce(ai.gemini_api_key_enc,'')<>''
            ELSE false
          END AS configured
        ) cred ON true
        LEFT JOIN %1$I.tenant_auth_policies auth ON auth.tenant_id=t.id
        LEFT JOIN %2$I.auth_providers ap ON ap.tenant_id=auth.tenant_id AND ap.id=auth.provider_id
        WHERE (p_tenant_id IS NULL OR t.id=p_tenant_id)
          AND (p_status IS NULL OR t.status=p_status)
          AND (p_search IS NULL OR t.name ILIKE '%%'||p_search||'%%' OR t.slug ILIKE '%%'||p_search||'%%')
        ORDER BY t.created_at DESC,t.id LIMIT p_limit OFFSET p_offset
      ) listed;
      RETURN COALESCE(result,'[]'::jsonb);
    END $body$
  $fn$, control_schema, app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) FROM PUBLIC',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenant_catalog(text,text,text,integer,integer) TO platform_rw',control_schema);
END $$;
