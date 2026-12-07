-- Unified administration for subject tutors and individually scoped reinforcement.
-- Additive: existing profiles, versions, messages and plans keep their IDs/history.
ALTER TABLE subject_tutor_profiles
  ADD COLUMN IF NOT EXISTS profile_type VARCHAR(24) NOT NULL DEFAULT 'SUBJECT',
  ADD COLUMN IF NOT EXISTS origin VARCHAR(24) NOT NULL DEFAULT 'LEGACY',
  ADD COLUMN IF NOT EXISTS audience_scope VARCHAR(24) NOT NULL DEFAULT 'ALL_SUBJECT',
  ADD COLUMN IF NOT EXISTS reinforcement_key CHAR(64);

DO $$ DECLARE c record; BEGIN
  FOR c IN SELECT conname FROM pg_constraint WHERE conrelid='subject_tutor_profiles'::regclass
    AND contype='c' AND pg_get_constraintdef(oid) ILIKE '%status%' LOOP
    EXECUTE format('ALTER TABLE subject_tutor_profiles DROP CONSTRAINT %I',c.conname);
  END LOOP;
END $$;
ALTER TABLE subject_tutor_profiles
  ADD CONSTRAINT chk_subject_tutor_profile_status CHECK(status IN ('DRAFT','ACTIVE','PAUSED','ARCHIVED')),
  ADD CONSTRAINT chk_subject_tutor_profile_type CHECK(profile_type IN ('SUBJECT','REINFORCEMENT')),
  ADD CONSTRAINT chk_subject_tutor_profile_origin CHECK(origin IN ('TEACHER','AUTOMATIC','LEGACY')),
  ADD CONSTRAINT chk_subject_tutor_profile_audience CHECK(audience_scope IN ('ALL_SUBJECT','SELECTED_STUDENTS'));
CREATE UNIQUE INDEX IF NOT EXISTS uq_subject_tutor_reinforcement_key
  ON subject_tutor_profiles(tenant_id,subject_id,reinforcement_key) WHERE reinforcement_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_subject_tutor_library
  ON subject_tutor_profiles(tenant_id,subject_id,profile_type,status,updated_at DESC);

CREATE TABLE IF NOT EXISTS subject_tutor_assignments (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  subject_id VARCHAR(64) NOT NULL,
  profile_id VARCHAR(64) NOT NULL,
  student_id VARCHAR(64) NOT NULL,
  section_id VARCHAR(64),
  source_plan_id VARCHAR(64),
  source_revision INTEGER,
  status VARCHAR(24) NOT NULL CHECK(status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED','COMPLETED','REVOKED','SUPERSEDED')),
  scope_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  assigned_by VARCHAR(64),
  assigned_at BIGINT NOT NULL,
  started_at BIGINT,
  completed_at BIGINT,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,student_id,id),
  UNIQUE(tenant_id,subject_id,profile_id,student_id,id),
  CONSTRAINT fk_tutor_assignment_subject FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id),
  CONSTRAINT fk_tutor_assignment_profile FOREIGN KEY(tenant_id,subject_id,profile_id) REFERENCES subject_tutor_profiles(tenant_id,subject_id,id),
  CONSTRAINT fk_tutor_assignment_student FOREIGN KEY(tenant_id,student_id) REFERENCES users(tenant_id,id),
  CONSTRAINT fk_tutor_assignment_section FOREIGN KEY(tenant_id,section_id) REFERENCES class_sections(tenant_id,id),
  CONSTRAINT fk_tutor_assignment_plan FOREIGN KEY(tenant_id,student_id,source_plan_id) REFERENCES remediation_plans(tenant_id,student_id,id),
  CONSTRAINT fk_tutor_assignment_actor FOREIGN KEY(tenant_id,assigned_by) REFERENCES users(tenant_id,id) ON DELETE SET NULL(assigned_by),
  CONSTRAINT chk_tutor_assignment_source_revision CHECK(source_revision IS NULL OR source_revision>0),
  CONSTRAINT chk_tutor_assignment_plan_revision CHECK((source_plan_id IS NULL)=(source_revision IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tutor_assignment_plan_revision
  ON subject_tutor_assignments(tenant_id,source_plan_id,source_revision) WHERE source_plan_id IS NOT NULL AND status NOT IN ('REVOKED','SUPERSEDED');
CREATE UNIQUE INDEX IF NOT EXISTS uq_tutor_assignment_active_profile_student
  ON subject_tutor_assignments(tenant_id,subject_id,profile_id,student_id)
  WHERE status IN ('PENDING_REVIEW','ASSIGNED','IN_PROGRESS','PAUSED');
CREATE INDEX IF NOT EXISTS idx_tutor_assignments_profile ON subject_tutor_assignments(tenant_id,subject_id,profile_id,status,assigned_at DESC);
CREATE INDEX IF NOT EXISTS idx_tutor_assignments_student ON subject_tutor_assignments(tenant_id,student_id,subject_id,status,assigned_at DESC);

CREATE TABLE IF NOT EXISTS subject_tutor_progress_events (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  id VARCHAR(64) NOT NULL,
  assignment_id VARCHAR(64) NOT NULL,
  objective_id VARCHAR(64) NOT NULL,
  evidence_id VARCHAR(128) NOT NULL,
  source_revision INTEGER NOT NULL CHECK(source_revision>0),
  achievement_bps INTEGER NOT NULL CHECK(achievement_bps BETWEEN 0 AND 10000),
  independence VARCHAR(16) NOT NULL CHECK(independence IN ('INDEPENDENT','ASSISTED','UNCONFIRMED')),
  event_source VARCHAR(24) NOT NULL CHECK(event_source IN ('WORKSHOP_RESULT','TEACHER_REVIEW','REINFORCEMENT_CHECK')),
  observed_at BIGINT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  PRIMARY KEY(tenant_id,id),
  UNIQUE(tenant_id,assignment_id,objective_id,evidence_id,source_revision),
  FOREIGN KEY(tenant_id,assignment_id) REFERENCES subject_tutor_assignments(tenant_id,id) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS idx_tutor_progress_assignment ON subject_tutor_progress_events(tenant_id,assignment_id,objective_id,observed_at DESC);

CREATE TABLE IF NOT EXISTS subject_tutor_reinforcement_policies (
  tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  subject_id VARCHAR(64) NOT NULL,
  revision INTEGER NOT NULL CHECK(revision>0),
  config JSONB NOT NULL,
  updated_by VARCHAR(64),
  updated_at BIGINT NOT NULL,
  PRIMARY KEY(tenant_id,subject_id),
  FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY(tenant_id,updated_by) REFERENCES users(tenant_id,id) ON DELETE SET NULL(updated_by)
);

-- New reinforcement conversations reuse the existing versioned conversation and
-- message stores; assignment_id is nullable for all legacy/general conversations.
ALTER TABLE subject_tutor_conversations ADD COLUMN IF NOT EXISTS assignment_id VARCHAR(64);
DO $$ BEGIN
  IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='fk_tutor_conversation_assignment') THEN
    ALTER TABLE subject_tutor_conversations ADD CONSTRAINT fk_tutor_conversation_assignment
      FOREIGN KEY(tenant_id,subject_id,profile_id,user_id,assignment_id)
      REFERENCES subject_tutor_assignments(tenant_id,subject_id,profile_id,student_id,id)
      ON DELETE RESTRICT;
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS idx_tutor_conversation_assignment
  ON subject_tutor_conversations(tenant_id,assignment_id,updated_at DESC) WHERE assignment_id IS NOT NULL;

-- Reuse durable open-tutor turn operations for reinforcement with an explicit scope.
ALTER TABLE subject_tutor_turn_operations
  ADD COLUMN IF NOT EXISTS workflow_type VARCHAR(24) NOT NULL DEFAULT 'SUBJECT_TUTOR',
  ADD COLUMN IF NOT EXISTS scope_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_subject_tutor_turn_scope
  ON subject_tutor_turn_operations(tenant_id,user_id,workflow_type,scope_id,status,updated_at DESC);

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['subject_tutor_assignments','subject_tutor_progress_events','subject_tutor_reinforcement_policies'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I',t);
    EXECUTE format('CREATE POLICY tenant_isolation ON %I USING(tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''app.tenant_id'',true))',t);
    EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO app_rw',t);
  END LOOP;
END $$;
