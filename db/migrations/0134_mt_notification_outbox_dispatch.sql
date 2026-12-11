-- Brevo: allow explicit notify dispatch for active tenants; default events stay unchanged.
-- Only tenant IDs are discoverable; outbox payloads remain protected by tenant RLS.
DO $$
DECLARE app_schema text := current_schema();
DECLARE control_schema text;
DECLARE provisioner_had_schema_create boolean;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  provisioner_had_schema_create := has_schema_privilege('platform_provisioner',control_schema,'CREATE');

  -- platform_provisioner already has a probe-only capability from 0080. Narrow
  -- that capability to metadata before allowing institutional event discovery.
  EXECUTE format('REVOKE SELECT ON %I.outbox_events FROM platform_provisioner',app_schema);
  EXECUTE format('GRANT SELECT (tenant_id,event_type,status) ON %I.outbox_events TO platform_provisioner',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS platform_institutional_outbox_pending_read ON %I.outbox_events',app_schema);
  EXECUTE format($policy$
    CREATE POLICY platform_institutional_outbox_pending_read ON %I.outbox_events
    FOR SELECT TO platform_provisioner
    USING (status='PENDING' AND event_type = ANY(ARRAY[
      'evaluate_evidence','authoring_generation','document_ingestion',
      'reinforcement_validation_ready','roster_import','academic_rollover','knowledge_embedding','notify'
    ]::text[]))
  $policy$,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_tenants_with_pending_institutional_outbox(
      p_limit integer DEFAULT 25,
      p_after_tenant_id text DEFAULT NULL,
      p_event_types text[] DEFAULT ARRAY[
        'evaluate_evidence','authoring_generation','document_ingestion',
        'reinforcement_validation_ready','roster_import','academic_rollover','knowledge_embedding'
      ]::text[]
    )
    RETURNS text[]
    LANGUAGE plpgsql
    SECURITY DEFINER
    SET search_path=pg_catalog,%2$I
    AS $body$
    DECLARE allowed_types text[];
    DECLARE tenant_ids text[];
    BEGIN
      IF p_limit < 1 OR p_limit > 200 THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_INSTITUTIONAL_OUTBOX_SCAN_LIMIT';
      END IF;
      SELECT coalesce(array_agg(DISTINCT requested.event_type ORDER BY requested.event_type),ARRAY[]::text[])
        INTO allowed_types
      FROM unnest(coalesce(p_event_types,ARRAY[]::text[])) AS requested(event_type)
      WHERE requested.event_type = ANY(ARRAY[
        'evaluate_evidence','authoring_generation','document_ingestion',
        'reinforcement_validation_ready','roster_import','academic_rollover','knowledge_embedding','notify'
      ]::text[]);
      IF cardinality(allowed_types)=0 THEN RETURN ARRAY[]::text[]; END IF;

      SELECT coalesce(array_agg(candidate.tenant_id ORDER BY candidate.tenant_id),ARRAY[]::text[])
        INTO tenant_ids
      FROM (
        SELECT DISTINCT o.tenant_id
        FROM %2$I.outbox_events o
        JOIN %2$I.tenants t ON t.id=o.tenant_id
        WHERE o.event_type::text=ANY(allowed_types) AND o.status='PENDING' AND t.status='ACTIVE'
          AND (p_after_tenant_id IS NULL OR o.tenant_id::text > p_after_tenant_id)
        ORDER BY o.tenant_id
        LIMIT p_limit
      ) candidate;
      RETURN tenant_ids;
    END
    $body$
  $fn$,control_schema,app_schema);
  -- PostgreSQL requires the new function owner to have CREATE on its schema
  -- when ownership changes. Grant it only for that operation, then restore
  -- the schema privilege state that existed before this migration.
  IF NOT provisioner_had_schema_create THEN
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO platform_provisioner',control_schema);
  END IF;
  EXECUTE format('ALTER FUNCTION %I.platform_tenants_with_pending_institutional_outbox(integer,text,text[]) OWNER TO platform_provisioner',control_schema);
  IF NOT provisioner_had_schema_create THEN
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM platform_provisioner',control_schema);
  END IF;
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_tenants_with_pending_institutional_outbox(integer,text,text[]) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_tenants_with_pending_institutional_outbox(integer,text,text[]) TO app_rw',control_schema);
END $$;
