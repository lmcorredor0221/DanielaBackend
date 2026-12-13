-- Bibliographic references cited by a course syllabus. References are metadata,
-- never indexed as readable course content unless the actual source is uploaded.
CREATE TABLE IF NOT EXISTS curriculum_catalog_sources (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  offering_id VARCHAR(64),
  source_file_id VARCHAR(64),
  kind VARCHAR(24) NOT NULL CHECK (kind IN ('BIBLIOGRAPHY','COURSE_DOCUMENT')),
  citation TEXT NOT NULL CHECK (length(btrim(citation)) BETWEEN 1 AND 2000),
  evidence TEXT NOT NULL CHECK (length(btrim(evidence)) BETWEEN 1 AND 600),
  confidence NUMERIC(4,3) NOT NULL CHECK (confidence BETWEEN 0 AND 1),
  created_by VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  retired_at BIGINT,
  PRIMARY KEY (tenant_id,id),
  FOREIGN KEY (tenant_id,subject_id) REFERENCES subjects(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,offering_id,subject_id) REFERENCES subject_offerings(tenant_id,id,subject_id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,source_file_id) REFERENCES files(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY (tenant_id,created_by) REFERENCES users(tenant_id,id) ON DELETE RESTRICT
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_curriculum_catalog_source_scope
  ON curriculum_catalog_sources(tenant_id,subject_id,COALESCE(offering_id,''),kind,lower(regexp_replace(btrim(citation),'[[:space:]]+',' ','g')))
  WHERE retired_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_curriculum_catalog_sources_scope
  ON curriculum_catalog_sources(tenant_id,subject_id,offering_id,created_at DESC)
  WHERE retired_at IS NULL;

ALTER TABLE curriculum_catalog_sources ENABLE ROW LEVEL SECURITY;
ALTER TABLE curriculum_catalog_sources FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON curriculum_catalog_sources
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON curriculum_catalog_sources TO app_rw;
