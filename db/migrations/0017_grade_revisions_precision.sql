-- TT06: preserve existing values; increase precision without recalculating history.
ALTER TABLE final_evaluations ALTER COLUMN ai_suggested_score TYPE NUMERIC(8,4);
ALTER TABLE final_evaluations ALTER COLUMN final_score TYPE NUMERIC(8,4);
ALTER TABLE evaluation_runs ALTER COLUMN suggested_score TYPE NUMERIC(8,4);
ALTER TABLE grades ALTER COLUMN score TYPE NUMERIC(8,4);
ALTER TABLE workshop_assignments ALTER COLUMN weight TYPE NUMERIC(8,4);
ALTER TABLE final_evaluations ADD COLUMN review_revision INTEGER NOT NULL DEFAULT 0 CHECK(review_revision>=0);
ALTER TABLE final_evaluations ADD COLUMN reviewed_session_revision INTEGER;
ALTER TABLE final_evaluations ADD CONSTRAINT uq_final_evaluations_tenant_id UNIQUE(tenant_id,id);
ALTER TABLE grades ADD COLUMN grade_revision_id VARCHAR(64);
ALTER TABLE grades ADD COLUMN grade_revision INTEGER NOT NULL DEFAULT 0 CHECK(grade_revision>=0);
ALTER TABLE grades ADD COLUMN base_score NUMERIC(8,4);
ALTER TABLE grades ADD COLUMN base_revision_id VARCHAR(64);
UPDATE grades SET base_score=score WHERE base_score IS NULL;
ALTER TABLE grades ADD FOREIGN KEY(tenant_id,grade_revision_id) REFERENCES grade_revisions(tenant_id,id);
ALTER TABLE grades ADD FOREIGN KEY(tenant_id,base_revision_id) REFERENCES grade_revisions(tenant_id,id);
ALTER TABLE class_sections ADD COLUMN grading_policy_snapshot JSONB;

CREATE TABLE evaluation_review_events (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  evaluation_id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  operation VARCHAR(16) NOT NULL CHECK(operation IN ('APPROVE','MODIFY','REVISE')),
  actor_id VARCHAR(64) NOT NULL,
  note TEXT NOT NULL,
  before_snapshot JSONB NOT NULL,
  after_snapshot JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,evaluation_id,revision),
  FOREIGN KEY(tenant_id,evaluation_id) REFERENCES final_evaluations(tenant_id,id),
  FOREIGN KEY(tenant_id,actor_id) REFERENCES users(tenant_id,id)
);
ALTER TABLE evaluation_review_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE evaluation_review_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON evaluation_review_events
  USING(tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON evaluation_review_events TO app_rw;
-- Existing services only INSERT ... ON CONFLICT DO NOTHING or SELECT evaluation runs.
REVOKE UPDATE,DELETE ON evaluation_runs FROM app_rw;
CREATE INDEX idx_grade_revisions_session ON grade_revisions(tenant_id,session_id,revision DESC);
