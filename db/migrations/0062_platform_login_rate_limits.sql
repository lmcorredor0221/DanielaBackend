-- AP-02: el límite global vive en su plano de control y no usa public.rate_limits.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema = 'public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format($ddl$
    CREATE TABLE IF NOT EXISTS %1$I.login_rate_limits (
      key VARCHAR(128) PRIMARY KEY,
      hit_count INTEGER NOT NULL CHECK (hit_count > 0),
      reset_at BIGINT NOT NULL
    )
  $ddl$, control_schema);
  EXECUTE format('CREATE INDEX IF NOT EXISTS platform_login_rate_limits_reset_idx ON %I.login_rate_limits(reset_at)', control_schema);
  EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.login_rate_limits FROM PUBLIC, app_rw', control_schema);
  EXECUTE format('COMMENT ON TABLE %I.login_rate_limits IS %L', control_schema,
    'Intentos de autenticación global con claves hash; sin identidad o dirección IP en claro.');
END $$;
