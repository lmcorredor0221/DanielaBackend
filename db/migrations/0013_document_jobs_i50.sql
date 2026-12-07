-- I50: documentos referenciados por ID, checksum verificable y jobs consultables tras reinicio.
ALTER TABLE files ADD COLUMN IF NOT EXISTS sha256 CHAR(64);

CREATE TABLE IF NOT EXISTS document_jobs (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    file_id VARCHAR(64) NOT NULL,
    status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED')),
    result JSONB,
    error TEXT,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    completed_at BIGINT,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_document_jobs_file FOREIGN KEY (tenant_id, file_id)
      REFERENCES files(tenant_id, id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_document_jobs_status ON document_jobs(tenant_id, status, updated_at);

ALTER TABLE document_jobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_jobs FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON document_jobs;
CREATE POLICY tenant_isolation ON document_jobs
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE document_jobs TO app_rw;
