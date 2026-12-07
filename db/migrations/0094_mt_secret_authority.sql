-- IA02c: credential tables are readable by the institutional runtime but only
-- writable through the platform-owned SECURITY DEFINER capabilities (0073).
DO $$
DECLARE
  app_schema text := current_schema();
  table_name text;
  relation_oid oid;
  column_grant record;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') THEN
    RAISE EXCEPTION 'IA02c requires app_rw and platform capability roles';
  END IF;

  FOREACH table_name IN ARRAY ARRAY['tenant_ai_configs','auth_providers'] LOOP
    relation_oid := to_regclass(format('%I.%I',app_schema,table_name));
    IF relation_oid IS NULL THEN
      RAISE EXCEPTION 'IA02c required relation is missing: %.%',app_schema,table_name;
    END IF;

    -- Remove any explicit per-column grant before removing the table grants.
    -- This also handles ACLs introduced by older installations independently
    -- from the table-level grant found during NC47.
    FOR column_grant IN
      SELECT a.attname, acl.privilege_type
      FROM pg_attribute a
      CROSS JOIN LATERAL aclexplode(a.attacl) acl
      WHERE a.attrelid=relation_oid
        AND a.attnum>0 AND NOT a.attisdropped
        AND acl.grantee=(SELECT oid FROM pg_roles WHERE rolname='app_rw')
        AND acl.privilege_type IN ('INSERT','UPDATE','REFERENCES')
    LOOP
      EXECUTE format('REVOKE %s (%I) ON TABLE %I.%I FROM app_rw',
        column_grant.privilege_type,column_grant.attname,app_schema,table_name);
    END LOOP;

    EXECUTE format('REVOKE INSERT,UPDATE,DELETE ON TABLE %I.%I FROM app_rw',app_schema,table_name);
    EXECUTE format('GRANT SELECT ON TABLE %I.%I TO app_rw',app_schema,table_name);

    IF has_table_privilege('app_rw',relation_oid,'INSERT') OR
       has_table_privilege('app_rw',relation_oid,'UPDATE') OR
       has_table_privilege('app_rw',relation_oid,'DELETE') THEN
      RAISE EXCEPTION 'IA02c failed to revoke institutional DML on %.%',app_schema,table_name;
    END IF;
    IF NOT has_table_privilege('app_rw',relation_oid,'SELECT') THEN
      RAISE EXCEPTION 'IA02c failed to retain runtime SELECT on %.%',app_schema,table_name;
    END IF;
    IF NOT has_table_privilege('platform_provisioner',relation_oid,'INSERT') OR
       NOT has_table_privilege('platform_provisioner',relation_oid,'UPDATE') OR
       NOT has_table_privilege('platform_provisioner',relation_oid,'SELECT') THEN
      RAISE EXCEPTION 'IA02c platform capability grants were not preserved on %.%',app_schema,table_name;
    END IF;
  END LOOP;
END $$;
