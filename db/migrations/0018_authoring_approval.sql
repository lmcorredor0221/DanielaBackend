-- CT09: legacy drafts stay unapproved; published versions and sessions are untouched.
ALTER TABLE workshop_drafts ADD COLUMN title TEXT NOT NULL DEFAULT '';
ALTER TABLE workshop_drafts ADD COLUMN status VARCHAR(16) NOT NULL DEFAULT 'DRAFT'
  CHECK(status IN ('DRAFT','IN_REVIEW','APPROVED','PUBLISHED'));
ALTER TABLE workshop_drafts ADD COLUMN publication JSONB NOT NULL DEFAULT '{}';
ALTER TABLE workshop_drafts ADD COLUMN context_snapshot JSONB;
ALTER TABLE workshop_drafts ADD COLUMN published_result JSONB;
ALTER TABLE workshop_drafts ADD COLUMN source_workshop_id VARCHAR(64);
ALTER TABLE workshop_drafts ADD COLUMN base_published_version INTEGER;
ALTER TABLE workshop_drafts ADD CONSTRAINT fk_draft_source_version
  FOREIGN KEY(tenant_id,source_workshop_id,base_published_version) REFERENCES workshop_versions(tenant_id,workshop_id,version_number);
UPDATE workshop_drafts SET title=COALESCE(NULLIF(config->>'title',''),'');
CREATE INDEX idx_drafts_teacher_updated ON workshop_drafts(tenant_id,teacher_id,updated_at DESC);
-- Ordinary individual assignments have no remediation plan. Existing recovery FKs remain enforced.
ALTER TABLE workshop_assignment_recipients ALTER COLUMN remediation_plan_id DROP NOT NULL;
ALTER TABLE workshop_assignment_recipients ALTER COLUMN recovery_blueprint DROP NOT NULL;
ALTER TABLE workshop_assignment_recipients ADD CONSTRAINT paired_recipient_remediation
  CHECK((remediation_plan_id IS NULL)=(recovery_blueprint IS NULL));
