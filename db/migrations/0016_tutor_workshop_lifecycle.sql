-- Additive TT01 contracts. No historical config, score, session or approval backfill.
ALTER TABLE subjects ADD COLUMN grade_level VARCHAR(100);
ALTER TABLE learning_sessions ADD COLUMN scoring_policy VARCHAR(32) NOT NULL DEFAULT 'RUBRIC_LEGACY'
  CHECK (scoring_policy IN ('RUBRIC_LEGACY','QUESTION_HELP_V1'));
ALTER TABLE learning_sessions ADD COLUMN policy_snapshot JSONB;
ALTER TABLE workshop_drafts ADD COLUMN content_hash CHAR(64);
ALTER TABLE workshop_drafts ADD COLUMN creation_mode VARCHAR(16) CHECK (creation_mode IN ('MANUAL','AI','DOCUMENT'));
ALTER TABLE workshop_versions ADD CONSTRAINT uq_versions_tenant_workshop_version UNIQUE(tenant_id,workshop_id,version_number);
ALTER TABLE competencies ADD CONSTRAINT uq_competencies_scope UNIQUE(tenant_id,subject_id,id);
ALTER TABLE concepts ADD CONSTRAINT uq_concepts_scope UNIQUE(tenant_id,subject_id,id);
ALTER TABLE learning_objectives ADD CONSTRAINT uq_objectives_scope UNIQUE(tenant_id,subject_id,id);
ALTER TABLE concepts ADD CONSTRAINT uq_concepts_competency_scope UNIQUE(tenant_id,subject_id,competency_id,id);
ALTER TABLE learning_objectives ADD CONSTRAINT uq_objectives_competency_scope UNIQUE(tenant_id,subject_id,competency_id,id);
ALTER TABLE evidence_records ADD CONSTRAINT uq_evidence_tenant_session UNIQUE(tenant_id,session_id,id);
ALTER TABLE learning_sessions ADD CONSTRAINT uq_sessions_tenant_student UNIQUE(tenant_id,student_id,id);

CREATE TABLE assessment_policy_versions (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id),
  id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  policy JSONB NOT NULL CHECK(jsonb_typeof(policy)='object'),
  created_by_id VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,revision),
  FOREIGN KEY(tenant_id,created_by_id) REFERENCES users(tenant_id,id)
);

CREATE TABLE workshop_version_items (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  phase_index INTEGER NOT NULL CHECK(phase_index>=0),
  item_index INTEGER NOT NULL CHECK(item_index>=0),
  max_points NUMERIC(16,4) NOT NULL CHECK(max_points>0),
  config JSONB NOT NULL,
  PRIMARY KEY(tenant_id,workshop_id,version_number,item_id),
  UNIQUE(tenant_id,workshop_id,version_number,item_id,subject_id),
  UNIQUE(tenant_id,workshop_id,version_number,phase_index,item_index),
  FOREIGN KEY(tenant_id,workshop_id,version_number) REFERENCES workshop_versions(tenant_id,workshop_id,version_number),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id)
);

CREATE TABLE workshop_item_curriculum (
  tenant_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  competency_id VARCHAR(64) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  concept_id VARCHAR(64) NOT NULL,
  PRIMARY KEY(tenant_id,workshop_id,version_number,item_id,competency_id,objective_id,concept_id),
  FOREIGN KEY(tenant_id,workshop_id,version_number,item_id,subject_id) REFERENCES workshop_version_items(tenant_id,workshop_id,version_number,item_id,subject_id),
  FOREIGN KEY(tenant_id,subject_id,competency_id) REFERENCES competencies(tenant_id,subject_id,id),
  FOREIGN KEY(tenant_id,subject_id,competency_id,objective_id) REFERENCES learning_objectives(tenant_id,subject_id,competency_id,id),
  FOREIGN KEY(tenant_id,subject_id,competency_id,concept_id) REFERENCES concepts(tenant_id,subject_id,competency_id,id)
);

CREATE TABLE workshop_approvals (
  tenant_id VARCHAR(64) NOT NULL,
  draft_id VARCHAR(64) NOT NULL,
  draft_revision INTEGER NOT NULL CHECK(draft_revision>0),
  content_hash CHAR(64) NOT NULL,
  approved_by_id VARCHAR(64) NOT NULL,
  approved_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,draft_id,draft_revision),
  FOREIGN KEY(tenant_id,draft_id) REFERENCES workshop_drafts(tenant_id,id),
  FOREIGN KEY(tenant_id,approved_by_id) REFERENCES users(tenant_id,id)
);

CREATE TABLE workshop_generation_operations (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  draft_id VARCHAR(64) NOT NULL,
  base_revision INTEGER NOT NULL CHECK(base_revision>0),
  idempotency_key VARCHAR(128) NOT NULL,
  context_hash CHAR(64) NOT NULL,
  creation_mode VARCHAR(16) NOT NULL CHECK(creation_mode IN ('AI','DOCUMENT')),
  status VARCHAR(16) NOT NULL CHECK(status IN ('PENDING','RUNNING','SUCCEEDED','FAILED','UNCERTAIN')),
  request JSONB NOT NULL,
  result JSONB,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,draft_id,idempotency_key),
  FOREIGN KEY(tenant_id,draft_id) REFERENCES workshop_drafts(tenant_id,id)
);

CREATE TABLE workshop_item_results (
  tenant_id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  workshop_id VARCHAR(64) NOT NULL,
  version_number INTEGER NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  status VARCHAR(40) NOT NULL CHECK(status IN ('AWAITING_INITIAL_RESPONSE','HELP_REQUESTED','AWAITING_ASSISTED_RESPONSE','CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED')),
  cycle_index INTEGER NOT NULL CHECK(cycle_index BETWEEN 0 AND 3),
  highest_delivered_level INTEGER NOT NULL CHECK(highest_delivered_level BETWEEN 0 AND 3),
  revision INTEGER NOT NULL CHECK(revision>0),
  max_points NUMERIC(16,4) NOT NULL CHECK(max_points>0),
  points NUMERIC(20,8),
  evidence_id VARCHAR(64),
  verification JSONB,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,session_id,item_id),
  CHECK(points IS NULL OR (points>=0 AND points<=max_points)),
  CHECK(status<>'REVIEW_REQUIRED' OR points IS NULL),
  CHECK(status<>'INCORRECT_EXHAUSTED' OR (cycle_index=3 AND points=0)),
  FOREIGN KEY(tenant_id,session_id) REFERENCES learning_sessions(tenant_id,id),
  FOREIGN KEY(tenant_id,workshop_id,version_number,item_id) REFERENCES workshop_version_items(tenant_id,workshop_id,version_number,item_id),
  FOREIGN KEY(tenant_id,session_id,evidence_id) REFERENCES evidence_records(tenant_id,session_id,id)
);

CREATE TABLE workshop_help_deliveries (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  cycle_index INTEGER NOT NULL CHECK(cycle_index BETWEEN 1 AND 3),
  help_level INTEGER NOT NULL CHECK(help_level BETWEEN 1 AND 3),
  kind VARCHAR(20) NOT NULL CHECK(kind IN ('HINT','SOCRATIC','EXPLANATION','TEACHER')),
  actor_id VARCHAR(64) NOT NULL,
  idempotency_key VARCHAR(128) NOT NULL,
  content TEXT NOT NULL CHECK(length(trim(content))>0),
  delivered_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,session_id,item_id,cycle_index),
  UNIQUE(tenant_id,session_id,idempotency_key),
  FOREIGN KEY(tenant_id,session_id,item_id) REFERENCES workshop_item_results(tenant_id,session_id,item_id)
);

CREATE FUNCTION check_workshop_item_session_version() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM learning_sessions s JOIN workshop_assignments a
    ON a.tenant_id=s.tenant_id AND a.id=s.assignment_id
    WHERE s.tenant_id=NEW.tenant_id AND s.id=NEW.session_id
      AND s.workshop_version_number=NEW.version_number AND a.workshop_id=NEW.workshop_id) THEN
    RAISE EXCEPTION 'Item result does not belong to pinned session version' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER item_session_version BEFORE INSERT OR UPDATE OF session_id,workshop_id,version_number,item_id
  ON workshop_item_results FOR EACH ROW EXECUTE FUNCTION check_workshop_item_session_version();

CREATE TABLE workshop_item_responses (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  cycle_index INTEGER NOT NULL CHECK(cycle_index BETWEEN 0 AND 3),
  idempotency_key VARCHAR(128) NOT NULL,
  response TEXT NOT NULL,
  verification JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,session_id,item_id,cycle_index),
  UNIQUE(tenant_id,session_id,idempotency_key),
  FOREIGN KEY(tenant_id,session_id,item_id) REFERENCES workshop_item_results(tenant_id,session_id,item_id)
);

CREATE TABLE workshop_interventions (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  item_id VARCHAR(64) NOT NULL,
  source_revision INTEGER NOT NULL,
  status VARCHAR(16) NOT NULL CHECK(status IN ('OPEN','RESOLVED','SUPERSEDED')),
  reason TEXT NOT NULL,
  resolution JSONB,
  resolved_by_id VARCHAR(64),
  created_at BIGINT NOT NULL,
  resolved_at BIGINT,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,session_id,item_id,source_revision),
  FOREIGN KEY(tenant_id,session_id,item_id) REFERENCES workshop_item_results(tenant_id,session_id,item_id),
  FOREIGN KEY(tenant_id,resolved_by_id) REFERENCES users(tenant_id,id)
);

CREATE TABLE remediation_plans (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  source_session_id VARCHAR(64) NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>0),
  status VARCHAR(32) NOT NULL CHECK(status IN ('WAITING_REVIEW','ACTIVE','AWAITING_APPROVAL','COMPLETED','SUPERSEDED')),
  gaps JSONB NOT NULL,
  policy_snapshot JSONB NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,student_id,id),
  UNIQUE(tenant_id,source_session_id,source_revision),
  FOREIGN KEY(tenant_id,student_id,source_session_id) REFERENCES learning_sessions(tenant_id,student_id,id),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id)
);

-- Separate recipient relation retains the legacy section assignment uniqueness.
CREATE TABLE workshop_assignment_recipients (
  tenant_id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  remediation_plan_id VARCHAR(64) NOT NULL,
  recovery_blueprint JSONB NOT NULL,
  PRIMARY KEY(tenant_id,assignment_id,student_id),
  UNIQUE(tenant_id,remediation_plan_id),
  FOREIGN KEY(tenant_id,assignment_id) REFERENCES workshop_assignments(tenant_id,id),
  FOREIGN KEY(tenant_id,student_id) REFERENCES users(tenant_id,id),
  FOREIGN KEY(tenant_id,student_id,remediation_plan_id) REFERENCES remediation_plans(tenant_id,student_id,id)
);

CREATE TABLE grade_revisions (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  session_id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  score NUMERIC(12,8),
  published_score NUMERIC(8,4),
  snapshot JSONB NOT NULL,
  reason TEXT NOT NULL,
  actor_id VARCHAR(64) NOT NULL,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,session_id,revision),
  CHECK(score IS NULL OR score BETWEEN 0 AND 5),
  CHECK(published_score IS NULL OR published_score BETWEEN 0 AND 5),
  FOREIGN KEY(tenant_id,session_id) REFERENCES learning_sessions(tenant_id,id),
  FOREIGN KEY(tenant_id,actor_id) REFERENCES users(tenant_id,id)
);

CREATE TABLE recovery_credits (
  tenant_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  source_session_id VARCHAR(64) NOT NULL,
  source_item_id VARCHAR(64) NOT NULL,
  remediation_session_id VARCHAR(64) NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>0),
  remediation_revision INTEGER NOT NULL CHECK(remediation_revision>0),
  exact_points NUMERIC(20,8) NOT NULL,
  published_delta NUMERIC(12,4) NOT NULL,
  compensates_id VARCHAR(64),
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,source_session_id,source_item_id,remediation_session_id,source_revision,remediation_revision),
  UNIQUE(tenant_id,compensates_id),
  CHECK((compensates_id IS NULL AND exact_points>=0 AND published_delta>=0) OR (compensates_id IS NOT NULL AND exact_points<=0 AND published_delta<=0)),
  FOREIGN KEY(tenant_id,source_session_id,source_item_id) REFERENCES workshop_item_results(tenant_id,session_id,item_id),
  FOREIGN KEY(tenant_id,remediation_session_id) REFERENCES learning_sessions(tenant_id,id),
  FOREIGN KEY(tenant_id,compensates_id) REFERENCES recovery_credits(tenant_id,id)
);

CREATE TABLE recovery_budget_reservations (
  tenant_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  period_id VARCHAR(64) NOT NULL,
  scope VARCHAR(16) NOT NULL CHECK(scope IN ('PERIOD','COURSE','SOURCE','ITEM')),
  scope_id VARCHAR(128) NOT NULL,
  exact_used NUMERIC(20,8) NOT NULL CHECK(exact_used>=0),
  published_used NUMERIC(12,4) NOT NULL CHECK(published_used>=0),
  revision INTEGER NOT NULL CHECK(revision>0),
  PRIMARY KEY(tenant_id,student_id,period_id,scope,scope_id),
  FOREIGN KEY(tenant_id,student_id) REFERENCES users(tenant_id,id),
  FOREIGN KEY(tenant_id,period_id) REFERENCES academic_periods(tenant_id,id)
);

DO $$
DECLARE target_table text;
BEGIN
  FOREACH target_table IN ARRAY ARRAY['assessment_policy_versions','workshop_version_items','workshop_item_curriculum',
    'workshop_approvals','workshop_generation_operations','workshop_item_results','workshop_help_deliveries',
    'workshop_item_responses','workshop_interventions','remediation_plans','workshop_assignment_recipients',
    'grade_revisions','recovery_credits','recovery_budget_reservations'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',target_table);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',target_table);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING (tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK (tenant_id=current_setting(''app.tenant_id'',true))',target_table);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON %I TO app_rw',target_table);
  END LOOP;
END $$;

-- Immutable evidence/policy history: future revisions are append-only.
REVOKE UPDATE, DELETE ON assessment_policy_versions, workshop_help_deliveries, workshop_item_responses,
  grade_revisions, recovery_credits, workshop_approvals FROM app_rw;
CREATE INDEX idx_interventions_status ON workshop_interventions(tenant_id,status,created_at);
CREATE INDEX idx_generation_status ON workshop_generation_operations(tenant_id,status,updated_at);
CREATE INDEX idx_remediation_student ON remediation_plans(tenant_id,student_id,status);
