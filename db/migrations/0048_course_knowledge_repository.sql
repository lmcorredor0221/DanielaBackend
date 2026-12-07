-- Course-owned knowledge catalog. Consumer selections are references, never copies.
ALTER TABLE knowledge_sources
  ALTER COLUMN tutor_profile_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS source_status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE',
  ADD COLUMN IF NOT EXISTS content_hash CHAR(64),
  ADD COLUMN IF NOT EXISTS pipeline_version VARCHAR(32) NOT NULL DEFAULT 'course-v1',
  ADD COLUMN IF NOT EXISTS file_id VARCHAR(64),
  ADD COLUMN IF NOT EXISTS supersedes_source_id VARCHAR(64),
  ADD COLUMN IF NOT EXISTS created_by VARCHAR(64),
  ADD COLUMN IF NOT EXISTS verified_by VARCHAR(64),
  ADD COLUMN IF NOT EXISTS verified_at BIGINT,
  ADD COLUMN IF NOT EXISTS created_at BIGINT NOT NULL DEFAULT 0,
  DROP CONSTRAINT IF EXISTS chk_knowledge_source_single_owner,
  DROP CONSTRAINT IF EXISTS fk_knowledge_source_owner_draft,
  DROP CONSTRAINT IF EXISTS fk_knowledge_source_tutor_profile,
  ADD CONSTRAINT chk_knowledge_source_status CHECK (source_status IN ('ACTIVE','ARCHIVED')),
  ADD CONSTRAINT chk_knowledge_source_content_hash CHECK (content_hash IS NULL OR content_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT fk_knowledge_source_file FOREIGN KEY (tenant_id,file_id)
    REFERENCES files(tenant_id,id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_knowledge_source_supersedes FOREIGN KEY (tenant_id,subject_id,supersedes_source_id)
    REFERENCES knowledge_sources(tenant_id,subject_id,id) ON DELETE RESTRICT,
  ADD CONSTRAINT fk_knowledge_source_created_by FOREIGN KEY (tenant_id,created_by)
    REFERENCES users(tenant_id,id) ON DELETE SET NULL (created_by),
  ADD CONSTRAINT fk_knowledge_source_verified_by FOREIGN KEY (tenant_id,verified_by)
    REFERENCES users(tenant_id,id) ON DELETE SET NULL (verified_by);

CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_source_subject_content_hash
  ON knowledge_sources(tenant_id,subject_id,content_hash) WHERE content_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_catalog
  ON knowledge_sources(tenant_id,subject_id,source_status,verified,title);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_file
  ON knowledge_sources(tenant_id,file_id) WHERE file_id IS NOT NULL;

-- OWNER remains only as a legacy provenance record or a catalog marker with no consumer.
-- REFERENCE always targets exactly one tutor or workshop draft.
ALTER TABLE knowledge_source_bindings
  DROP CONSTRAINT IF EXISTS chk_knowledge_binding_target,
  DROP CONSTRAINT IF EXISTS chk_knowledge_binding_owner,
  ADD COLUMN use_purpose VARCHAR(32) NOT NULL DEFAULT 'COURSE_CONTENT',
  ADD CONSTRAINT chk_knowledge_binding_target CHECK (
    (binding_type='OWNER' AND ((tutor_profile_id IS NULL AND draft_id IS NULL)
      OR ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL))))
    OR (binding_type='REFERENCE' AND ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL)))
  );
ALTER TABLE knowledge_source_bindings
  ADD CONSTRAINT chk_knowledge_binding_purpose CHECK (use_purpose IN ('AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE'));
DROP TRIGGER IF EXISTS trg_knowledge_source_owner_binding ON knowledge_sources;
DROP TRIGGER IF EXISTS trg_knowledge_binding_owner_matches ON knowledge_source_bindings;
DROP FUNCTION IF EXISTS validate_knowledge_source_owner_binding();

-- Durable, idempotent record of course ingestion. Extraction itself reuses document_jobs.
CREATE TABLE IF NOT EXISTS knowledge_ingestions (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64),
  request_id VARCHAR(128) NOT NULL,
  payload_sha256 CHAR(64) NOT NULL,
  file_id VARCHAR(64),
  source_id VARCHAR(64),
  stage VARCHAR(24) NOT NULL CHECK (stage IN ('RECEIVED','EXTRACTED','INDEXED','COMPLETED','FAILED')),
  status VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','COMPLETED','FAILED')),
  error_code VARCHAR(80),
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  completed_at BIGINT,
  PRIMARY KEY (tenant_id,id),
  CONSTRAINT uq_knowledge_ingestion_request UNIQUE (tenant_id,subject_id,request_id),
  CONSTRAINT fk_knowledge_ingestion_subject FOREIGN KEY (tenant_id,subject_id)
    REFERENCES subjects(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_knowledge_ingestion_actor FOREIGN KEY (tenant_id,actor_id)
    REFERENCES users(tenant_id,id) ON DELETE SET NULL (actor_id),
  CONSTRAINT fk_knowledge_ingestion_file FOREIGN KEY (tenant_id,file_id)
    REFERENCES files(tenant_id,id) ON DELETE SET NULL (file_id),
  CONSTRAINT fk_knowledge_ingestion_source FOREIGN KEY (tenant_id,subject_id,source_id)
    REFERENCES knowledge_sources(tenant_id,subject_id,id) ON DELETE SET NULL (source_id)
);
CREATE INDEX IF NOT EXISTS idx_knowledge_ingestions_status
  ON knowledge_ingestions(tenant_id,subject_id,status,updated_at DESC);
ALTER TABLE knowledge_ingestions ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_ingestions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_ingestions
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_ingestions TO app_rw;

-- Preserve historical configuration IDs. Backfill current explicit selections only.
INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,binding_type,created_at)
SELECT 'ksb_tutor_'||substr(md5(v.tenant_id||':'||v.subject_id||':'||v.profile_id||':'||v.version_number||':'||selected.source_id),1,32),
       v.tenant_id,v.subject_id,selected.source_id,v.profile_id,'REFERENCE',v.created_at
FROM subject_tutor_profile_versions v
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE WHEN jsonb_typeof(v.config->'knowledgeSourceIds')='array' THEN v.config->'knowledgeSourceIds' ELSE '[]'::jsonb END
) AS selected(source_id)
JOIN knowledge_sources s ON s.tenant_id=v.tenant_id AND s.subject_id=v.subject_id AND s.id=selected.source_id
WHERE s.verified=TRUE
ON CONFLICT DO NOTHING;

UPDATE knowledge_source_bindings b SET use_purpose=COALESCE(
  NULLIF(d.config->'knowledgeSourceRoles'->>b.source_id,''),'COURSE_CONTENT')
FROM workshop_drafts d
WHERE b.tenant_id=d.tenant_id AND b.draft_id=d.id AND b.binding_type='REFERENCE'
  AND d.config->'knowledgeSourceRoles'->>b.source_id IN ('AUTHORING_GUIDANCE','COURSE_CONTENT','CASE','PRIVATE_REFERENCE');

GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_sources,knowledge_source_bindings TO app_rw;
