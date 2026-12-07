-- 0006_session_optimistic_and_version_hashes.sql
-- Agrega columna version para bloqueo optimista en learning_sessions
-- y columnas tenant_id y content_hash en workshop_versions con RLS.

ALTER TABLE learning_sessions ADD COLUMN IF NOT EXISTS version INT NOT NULL DEFAULT 1;

ALTER TABLE workshop_versions ADD COLUMN IF NOT EXISTS tenant_id VARCHAR(64) REFERENCES tenants(id) ON DELETE CASCADE;
ALTER TABLE workshop_versions ADD COLUMN IF NOT EXISTS content_hash VARCHAR(64);

ALTER TABLE workshop_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE workshop_versions FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS workshop_versions_tenant_isolation ON workshop_versions;
CREATE POLICY workshop_versions_tenant_isolation ON workshop_versions
    FOR ALL TO app_rw
    USING (tenant_id = current_setting('app.current_tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.current_tenant_id', true));
