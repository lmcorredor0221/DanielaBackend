-- AP-09-06: expose only the tenant IDs that the dedicated probe worker must
-- visit. The capability cannot read or dispatch other outbox event types.
DO $$
DECLARE app_schema text := current_schema(); control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format('GRANT SELECT ON %I.outbox_events TO platform_provisioner',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_ai_probe_outbox_pending_read ON %I.outbox_events',app_schema);
  EXECUTE format('CREATE POLICY platform_ai_probe_outbox_pending_read ON %I.outbox_events FOR SELECT TO platform_provisioner USING (event_type=''platform_ai_connection_probe'' AND status=''PENDING'')',app_schema);
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenants_with_pending_ai_probes(p_limit integer DEFAULT 100)
    RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%2$I AS $body$
    DECLARE tenant_ids text[];
    BEGIN
      IF p_limit<1 OR p_limit>200 THEN RAISE EXCEPTION USING ERRCODE='22023',MESSAGE='INVALID_PROBE_DISPATCH_LIMIT'; END IF;
      SELECT coalesce(array_agg(candidate.tenant_id ORDER BY candidate.tenant_id),ARRAY[]::text[]) INTO tenant_ids
      FROM (
        SELECT DISTINCT o.tenant_id FROM %2$I.outbox_events o
        JOIN %2$I.tenants t ON t.id=o.tenant_id
        WHERE o.event_type='platform_ai_connection_probe' AND o.status='PENDING' AND t.status='ACTIVE'
        ORDER BY o.tenant_id LIMIT p_limit
      ) candidate;
      RETURN tenant_ids;
    END $body$
  $fn$,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_tenants_with_pending_ai_probes(integer) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenants_with_pending_ai_probes(integer) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenants_with_pending_ai_probes(integer) TO app_rw',control_schema);
END $$;
