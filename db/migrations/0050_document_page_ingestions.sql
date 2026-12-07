-- Additive document pipeline. Existing sources/versions and academic data are untouched.
ALTER TABLE academic_tenant_settings ADD COLUMN IF NOT EXISTS document_policy JSONB NOT NULL DEFAULT '{}';
ALTER TABLE academic_tenant_settings ADD COLUMN IF NOT EXISTS document_policy_revision INT NOT NULL DEFAULT 1;
ALTER TABLE knowledge_ingestions DROP CONSTRAINT IF EXISTS knowledge_ingestions_stage_check;
ALTER TABLE knowledge_ingestions DROP CONSTRAINT IF EXISTS knowledge_ingestions_status_check;
ALTER TABLE knowledge_ingestions ADD CONSTRAINT knowledge_ingestions_stage_check CHECK(stage IN ('RECEIVED','QUEUED','INSPECTING','EXTRACTING','EXTRACTED','AWAITING_REVIEW','INDEXING','INDEXED','COMPLETED','FAILED'));
ALTER TABLE knowledge_ingestions ADD CONSTRAINT knowledge_ingestions_status_check CHECK(status IN ('PENDING','RUNNING','PAUSED','COMPLETED','FAILED','CANCELLED'));
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS pipeline_version TEXT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS metadata JSONB NOT NULL DEFAULT '{}';
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS policy JSONB NOT NULL DEFAULT '{}';
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS total_units INT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS completed_units INT NOT NULL DEFAULT 0;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS extracted_characters BIGINT NOT NULL DEFAULT 0;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS manifest_hash TEXT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS lease_token TEXT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS lease_until BIGINT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS retry_count INT NOT NULL DEFAULT 0;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS error_message TEXT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS confirmed_at BIGINT;
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS confirmed_by VARCHAR(64);
ALTER TABLE knowledge_ingestions ADD COLUMN IF NOT EXISTS metrics JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS uq_document_active_ingestion ON knowledge_ingestions(tenant_id,subject_id,file_id,pipeline_version)
  WHERE pipeline_version='course-pages-v2' AND status<>'CANCELLED';

CREATE TABLE IF NOT EXISTS document_job_units (
  tenant_id VARCHAR(64) NOT NULL,
  ingestion_id VARCHAR(64) NOT NULL,
  unit_index INT NOT NULL CHECK(unit_index>0),
  unit_kind TEXT NOT NULL CHECK(unit_kind IN ('PAGE','BLOCK')),
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  characters INT NOT NULL,
  issue TEXT,
  issue_acknowledged BOOLEAN NOT NULL DEFAULT FALSE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,ingestion_id,unit_index),
  FOREIGN KEY(tenant_id,ingestion_id) REFERENCES knowledge_ingestions(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS knowledge_ingestion_chunks (
  tenant_id VARCHAR(64) NOT NULL, ingestion_id VARCHAR(64) NOT NULL,
  chunk_index INT NOT NULL, content TEXT NOT NULL,
  page_start INT, page_end INT,
  PRIMARY KEY(tenant_id,ingestion_id,chunk_index),
  FOREIGN KEY(tenant_id,ingestion_id) REFERENCES knowledge_ingestions(tenant_id,id) ON DELETE CASCADE
);
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS page_start INT;
ALTER TABLE knowledge_chunks ADD COLUMN IF NOT EXISTS page_end INT;
ALTER TABLE document_job_units ENABLE ROW LEVEL SECURITY;
ALTER TABLE document_job_units FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON document_job_units USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
ALTER TABLE knowledge_ingestion_chunks ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_ingestion_chunks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_ingestion_chunks USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON document_job_units,knowledge_ingestion_chunks TO app_rw;
