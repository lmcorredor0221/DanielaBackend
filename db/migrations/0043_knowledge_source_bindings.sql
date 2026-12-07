-- Explicit consumer bindings; existing source ownership remains in tutor_profile_id.
ALTER TABLE knowledge_sources
  ADD CONSTRAINT uq_knowledge_source_tenant_subject_id UNIQUE (tenant_id,subject_id,id);

CREATE TABLE IF NOT EXISTS knowledge_source_bindings (
  id VARCHAR(64) PRIMARY KEY,
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id VARCHAR(64) NOT NULL,
  source_id VARCHAR(64) NOT NULL,
  tutor_profile_id VARCHAR(64),
  draft_id VARCHAR(64),
  binding_type VARCHAR(16) NOT NULL CHECK (binding_type IN ('OWNER','REFERENCE')),
  created_by VARCHAR(64),
  created_at BIGINT NOT NULL,
  CONSTRAINT chk_knowledge_binding_target CHECK ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL)),
  CONSTRAINT chk_knowledge_binding_owner CHECK (binding_type<>'OWNER' OR (tutor_profile_id IS NOT NULL AND draft_id IS NULL)),
  CONSTRAINT fk_knowledge_binding_source FOREIGN KEY (tenant_id,subject_id,source_id)
    REFERENCES knowledge_sources(tenant_id,subject_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_knowledge_binding_tutor FOREIGN KEY (tenant_id,subject_id,tutor_profile_id)
    REFERENCES subject_tutor_profiles(tenant_id,subject_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_knowledge_binding_draft FOREIGN KEY (tenant_id,draft_id)
    REFERENCES workshop_drafts(tenant_id,id) ON DELETE CASCADE,
  CONSTRAINT fk_knowledge_binding_actor FOREIGN KEY (tenant_id,created_by)
    REFERENCES users(tenant_id,id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_binding_tutor
  ON knowledge_source_bindings(tenant_id,subject_id,source_id,tutor_profile_id,binding_type) WHERE tutor_profile_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_knowledge_binding_draft
  ON knowledge_source_bindings(tenant_id,subject_id,source_id,draft_id,binding_type) WHERE draft_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_knowledge_binding_source
  ON knowledge_source_bindings(tenant_id,subject_id,source_id);

-- Existing tutor ownership is represented explicitly. This adds associations only;
-- no source, draft, conversation, or grade content is changed.
INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,tutor_profile_id,binding_type,created_at)
SELECT 'ksb_owner_'||substr(md5(ks.tenant_id||':'||ks.id||':'||ks.tutor_profile_id),1,32),ks.tenant_id,ks.subject_id,ks.id,ks.tutor_profile_id,'OWNER',0
FROM knowledge_sources ks WHERE ks.tutor_profile_id IS NOT NULL
ON CONFLICT DO NOTHING;

-- A selected source ID in a saved workshop draft is the explicit teacher choice.
-- Bind only verified sources from the same tenant and subject; invalid references remain untouched.
INSERT INTO knowledge_source_bindings(id,tenant_id,subject_id,source_id,draft_id,binding_type,created_at)
SELECT 'ksb_draft_'||substr(md5(d.tenant_id||':'||d.id||':'||source.id),1,32),d.tenant_id,d.subject_id,source.id,d.id,'REFERENCE',d.updated_at
FROM workshop_drafts d
CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE WHEN jsonb_typeof(d.config->'knowledgeSourceIds')='array' THEN d.config->'knowledgeSourceIds' ELSE '[]'::jsonb END
) AS selected(source_id)
JOIN knowledge_sources source ON source.tenant_id=d.tenant_id AND source.subject_id=d.subject_id
  AND source.id=selected.source_id AND source.verified=TRUE
ON CONFLICT DO NOTHING;

ALTER TABLE knowledge_source_bindings ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_source_bindings FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation ON knowledge_source_bindings;
CREATE POLICY tenant_isolation ON knowledge_source_bindings
  USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_source_bindings TO app_rw;
