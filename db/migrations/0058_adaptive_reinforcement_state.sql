-- Additive state for shared reinforcement cohorts and private learner mastery.
-- Existing plans, grades, workshops, assignments and evidence remain untouched.
CREATE TABLE IF NOT EXISTS subject_tutor_reinforcement_cohorts (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  section_id VARCHAR(64),
  period_id VARCHAR(64),
  gap_signature CHAR(64) NOT NULL,
  profile_id VARCHAR(64),
  policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(policy_revision>=0),
  learner_count INTEGER NOT NULL DEFAULT 0 CHECK(learner_count>=0),
  denominator_count INTEGER NOT NULL DEFAULT 0 CHECK(denominator_count>=0),
  status VARCHAR(20) NOT NULL DEFAULT 'OBSERVING' CHECK(status IN ('OBSERVING','ACTIVE','PAUSED','ARCHIVED')),
  config_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,subject_id,section_id,period_id,gap_signature),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,section_id) REFERENCES class_sections(tenant_id,id) ON DELETE SET NULL(section_id),
  FOREIGN KEY(tenant_id,subject_id,profile_id) REFERENCES subject_tutor_profiles(tenant_id,subject_id,id) ON DELETE SET NULL(profile_id)
);

CREATE TABLE IF NOT EXISTS subject_tutor_assignment_gap_links (
  tenant_id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  source_plan_id VARCHAR(64) NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>0),
  source_item_id VARCHAR(64) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  cohort_id VARCHAR(64),
  evidence_id VARCHAR(128),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,assignment_id,source_plan_id,source_revision,source_item_id,objective_id),
  FOREIGN KEY(tenant_id,assignment_id) REFERENCES subject_tutor_assignments(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,source_plan_id) REFERENCES remediation_plans(tenant_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(tenant_id,cohort_id) REFERENCES subject_tutor_reinforcement_cohorts(tenant_id,id) ON DELETE SET NULL(cohort_id)
);
CREATE INDEX IF NOT EXISTS idx_assignment_gap_active ON subject_tutor_assignment_gap_links(tenant_id,assignment_id,active,objective_id);
CREATE INDEX IF NOT EXISTS idx_cohort_scope ON subject_tutor_reinforcement_cohorts(tenant_id,subject_id,section_id,period_id,status);

CREATE TABLE IF NOT EXISTS subject_tutor_learning_states (
  tenant_id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  stage VARCHAR(24) NOT NULL DEFAULT 'DIAGNOSE' CHECK(stage IN ('DIAGNOSE','CONCEPT','GUIDED_EXAMPLE','PRACTICE','TRANSFER','READY','VALIDATING','CLOSED','TEACHER_REVIEW')),
  comprehension_bps INTEGER NOT NULL DEFAULT 0 CHECK(comprehension_bps BETWEEN 0 AND 10000),
  independent_checks INTEGER NOT NULL DEFAULT 0 CHECK(independent_checks>=0),
  transfer_passed BOOLEAN NOT NULL DEFAULT FALSE,
  readiness_revision INTEGER NOT NULL DEFAULT 0 CHECK(readiness_revision>=0),
  validation_cycle INTEGER NOT NULL DEFAULT 0 CHECK(validation_cycle>=0),
  last_event_id VARCHAR(64),
  policy_revision INTEGER NOT NULL DEFAULT 0 CHECK(policy_revision>=0),
  state_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,assignment_id,objective_id),
  FOREIGN KEY(tenant_id,assignment_id) REFERENCES subject_tutor_assignments(tenant_id,id) ON DELETE RESTRICT
);

ALTER TABLE subject_tutor_assignments
  ADD COLUMN IF NOT EXISTS cohort_id VARCHAR(64);
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='fk_tutor_assignment_cohort') THEN
    ALTER TABLE subject_tutor_assignments ADD CONSTRAINT fk_tutor_assignment_cohort
      FOREIGN KEY(tenant_id,cohort_id) REFERENCES subject_tutor_reinforcement_cohorts(tenant_id,id) ON DELETE SET NULL(cohort_id);
  END IF;
END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['subject_tutor_reinforcement_cohorts','subject_tutor_assignment_gap_links','subject_tutor_learning_states'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING(tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''app.tenant_id'',true))',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO app_rw',t);
  END LOOP;
END $$;
