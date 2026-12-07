-- AP-05-01 follow-up: expose lifecycle audit events/reasons through the bounded platform activity API.
DO $$
DECLARE control_schema text;
BEGIN
  control_schema := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenant_activity(p_tenant_id text DEFAULT NULL,p_limit integer DEFAULT 50)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE result jsonb;
    BEGIN
      IF p_limit<1 OR p_limit>100 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PAGE'; END IF;
      SELECT COALESCE(jsonb_agg(jsonb_build_object('id',a.id,'actorId',a.actor_id,'tenantId',a.target_tenant_id,
        'action',a.action,'entity',a.entity,'entityId',a.entity_id,'outcome',a.outcome,'reason',a.reason,
        'metadata',a.metadata,'correlationId',a.correlation_id,'createdAt',a.created_at)
        ORDER BY a.created_at DESC,a.id DESC),'[]'::jsonb) INTO result
      FROM (SELECT id,actor_id,target_tenant_id,action,entity,entity_id,outcome,reason,metadata,correlation_id,created_at
        FROM %1$I.audit_events WHERE (p_tenant_id IS NULL OR target_tenant_id=p_tenant_id)
          AND action IN ('TENANT_PROVISION_INITIAL_ADMIN','TENANT_ADMIN_LOCAL_LINK_ISSUED','INITIAL_ADMIN_ACTIVATED',
            'TENANT_CONFIGURATION_UPDATED','TENANT_SUSPENDED','TENANT_REACTIVATED','TENANT_ARCHIVED','TENANT_RESTORED')
        ORDER BY created_at DESC,id DESC LIMIT p_limit) a;
      RETURN COALESCE(result,'[]'::jsonb);
    END $body$;
  $fn$,control_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_tenant_activity(text,integer) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenant_activity(text,integer) FROM PUBLIC',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenant_activity(text,integer) TO platform_rw',control_schema);
END $$;
