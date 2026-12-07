-- 0014_rls_notifications_and_audit.sql
-- Aplica Row Level Security (RLS) estricto y grants de mínimo privilegio (app_rw)
-- para notification_deliveries y notification_preferences creadas en 0011.

DO $$
DECLARE
    tbl text;
    cur_schema text := current_schema();
    extra_tables text[] := ARRAY[
        'notification_deliveries',
        'notification_preferences'
    ];
BEGIN
    FOREACH tbl IN ARRAY extra_tables LOOP
        IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = cur_schema AND table_name = tbl) THEN
            EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
            EXECUTE format(
                'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true));',
                tbl
            );
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO app_rw;', tbl);
        END IF;
    END LOOP;
END $$;
