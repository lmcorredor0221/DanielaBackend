-- Configuración docente común a la materia y procedencia exacta de evidencia.
-- Los registros históricos permanecen sin contexto; nunca inventar referencias.
ALTER TABLE subjects ADD COLUMN IF NOT EXISTS tutor_config JSONB NOT NULL DEFAULT '{}';
ALTER TABLE evidence_records ADD COLUMN IF NOT EXISTS context JSONB NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS subject_tutor_messages (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id),
    subject_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    role VARCHAR(16) NOT NULL CHECK (role IN ('student', 'assistant')),
    content TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects(tenant_id, id),
    FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id)
);
CREATE INDEX IF NOT EXISTS idx_subject_tutor_history
    ON subject_tutor_messages(tenant_id, subject_id, user_id, created_at);
ALTER TABLE subject_tutor_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_messages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON subject_tutor_messages;
CREATE POLICY tenant_isolation ON subject_tutor_messages
    USING (tenant_id = current_setting('app.tenant_id', true))
    WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_messages TO app_rw;
