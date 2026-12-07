-- Recoverable authoring-draft removal; preserve content, previews and approvals for audit/restore.
ALTER TABLE workshop_drafts ADD COLUMN deleted_at BIGINT;
ALTER TABLE workshop_drafts ADD COLUMN deleted_by_id VARCHAR(64);
CREATE INDEX idx_workshop_drafts_deleted_teacher
  ON workshop_drafts(tenant_id,teacher_id,deleted_at,updated_at DESC);

CREATE TABLE workshop_draft_lifecycle_events (
  id VARCHAR(64) NOT NULL,
  tenant_id VARCHAR(64) NOT NULL,
  draft_id VARCHAR(64) NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  request_id VARCHAR(128) NOT NULL,
  action VARCHAR(16) NOT NULL CHECK(action IN ('DELETE','RESTORE')),
  previous_status VARCHAR(16) NOT NULL CHECK(previous_status IN ('DRAFT','IN_REVIEW','APPROVED')),
  revision INTEGER NOT NULL CHECK(revision>0),
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,draft_id,actor_id,request_id),
  FOREIGN KEY(tenant_id,draft_id) REFERENCES workshop_drafts(tenant_id,id) ON DELETE RESTRICT
);
ALTER TABLE workshop_draft_lifecycle_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE workshop_draft_lifecycle_events FORCE ROW LEVEL SECURITY;
CREATE POLICY workshop_draft_lifecycle_tenant ON workshop_draft_lifecycle_events
  USING(tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON workshop_draft_lifecycle_events TO app_rw;
