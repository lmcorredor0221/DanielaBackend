-- AP-11-UX-04: bounded filters for the platform activity view.
-- Keep the prior capability in place for rolling deploys; the current API calls this signature.
DO $$
DECLARE control_schema text;
BEGIN
  control_schema := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenant_activity(
      p_tenant_id text DEFAULT NULL,p_action text DEFAULT NULL,p_from bigint DEFAULT NULL,p_to bigint DEFAULT NULL,p_limit integer DEFAULT 100)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF p_limit<1 OR p_limit>100 OR (p_from IS NOT NULL AND p_from<0) OR (p_to IS NOT NULL AND p_to<1)
        OR (p_from IS NOT NULL AND p_to IS NOT NULL AND (p_from>=p_to OR p_to-p_from>31622400000)) THEN
        RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_AUDIT_FILTER';
      END IF;
      SELECT COALESCE(jsonb_agg(jsonb_build_object('id',a.id,'actorId',a.actor_id,'tenantId',a.target_tenant_id,
        'action',a.action,'entity',a.entity,'entityId',a.entity_id,'outcome',a.outcome,'reason',a.reason,
        'metadata',a.metadata,'correlationId',a.correlation_id,'createdAt',a.created_at)
        ORDER BY a.created_at DESC,a.id DESC),'[]'::jsonb) INTO result
      FROM (SELECT id,actor_id,target_tenant_id,action,entity,entity_id,outcome,reason,metadata,correlation_id,created_at
        FROM %1$I.audit_events WHERE (p_tenant_id IS NULL OR target_tenant_id=p_tenant_id)
          AND (p_action IS NULL OR action=p_action)
          AND (p_from IS NULL OR created_at>=p_from) AND (p_to IS NULL OR created_at<p_to)
          AND action IN (
            'TENANT_PROVISION_INITIAL_ADMIN','TENANT_ADMIN_LOCAL_LINK_ISSUED','INITIAL_ADMIN_ACTIVATED',
            'TENANT_CONFIGURATION_UPDATED','TENANT_SUSPENDED','TENANT_REACTIVATED','TENANT_ARCHIVED','TENANT_RESTORED',
            'TENANT_AI_CONFIGURATION_UPDATED','TENANT_AUTH_PROVIDER_UPDATED','TENANT_AUTH_POLICY_UPDATED','TENANT_AUTH_PROVIDER_VALIDATED',
            'TENANT_AI_CONNECTION_PROBE_REQUESTED','TENANT_AI_CONNECTION_PROBE_COMPLETED','TENANT_AI_CONNECTION_PROBE_FAILED','TENANT_AI_CONNECTION_PROBE_UNKNOWN',
            'LICENSE_PERIOD_CREATED','LICENSE_PERIOD_CONFIRMED','LICENSE_PERIOD_AMENDED','LICENSE_PERIOD_CLOSED','LICENSE_PERIOD_CANCELLED',
            'PERIOD_COST_CREATED','PERIOD_COST_REVERSED','PLATFORM_ANALYTICS_EXPORT')
        ORDER BY created_at DESC,id DESC LIMIT p_limit) a;
      RETURN COALESCE(result,'[]'::jsonb);
    END $body$;
  $fn$,control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_tenant_activity(text,text,bigint,bigint,integer) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenant_activity(text,text,bigint,bigint,integer) FROM PUBLIC',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenant_activity(text,text,bigint,bigint,integer) TO platform_rw',control_schema);
END $$;
