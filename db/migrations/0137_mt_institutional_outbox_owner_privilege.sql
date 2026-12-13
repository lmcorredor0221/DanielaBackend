-- Keep the previously applied 0133 migration immutable. PostgreSQL requires
-- the target role to have CREATE on the function's schema when ownership is
-- assigned, so grant it only for that operation and restore the prior state.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  provisioner_had_schema_create boolean;
BEGIN
  control_schema := CASE
    WHEN app_schema = 'public' THEN 'platform_control'
    ELSE app_schema || '_platform_control'
  END;

  provisioner_had_schema_create := has_schema_privilege(
    'platform_provisioner', control_schema, 'CREATE'
  );

  IF NOT provisioner_had_schema_create THEN
    EXECUTE format('GRANT CREATE ON SCHEMA %I TO platform_provisioner', control_schema);
  END IF;

  EXECUTE format(
    'ALTER FUNCTION %I.platform_tenants_with_pending_institutional_outbox(integer,text,text[]) OWNER TO platform_provisioner',
    control_schema
  );

  IF NOT provisioner_had_schema_create THEN
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM platform_provisioner', control_schema);
  END IF;
END $$;
