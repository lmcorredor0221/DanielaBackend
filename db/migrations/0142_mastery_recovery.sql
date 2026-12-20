-- Only new publications adopt the current period policy. NULL means legacy.
ALTER TABLE workshop_assignments ADD COLUMN recovery_rule jsonb;
CREATE FUNCTION freeze_workshop_recovery() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.status='PUBLISHED' AND OLD.published_version_number=NEW.published_version_number THEN
    NEW.recovery_rule := OLD.recovery_rule;
    RETURN NEW;
  END IF;
  NEW.recovery_rule := NULL;
  IF NEW.is_graded AND NEW.status='PUBLISHED' THEN
    SELECT jsonb_build_object('revision',m.revision,'period',c.period_id,'subject',c.subject_id,'settings',m.settings)
      INTO NEW.recovery_rule
      FROM class_sections c JOIN mastery_policies m ON m.tenant_id=c.tenant_id AND m.period_id=c.period_id
       AND m.subject_id IN ('',c.subject_id) AND m.section_id IN ('',c.id) AND m.published
     WHERE c.tenant_id=NEW.tenant_id AND c.id=NEW.section_id
     ORDER BY (m.section_id<>'') DESC,(m.subject_id<>'') DESC,m.revision DESC LIMIT 1;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER freeze_workshop_recovery BEFORE INSERT OR UPDATE OF status,published_version_number,recovery_rule
  ON workshop_assignments FOR EACH ROW EXECUTE FUNCTION freeze_workshop_recovery();

-- Source version and grade revisions are independent. Never overwrite evidence.
CREATE TABLE mastery_recovery_events (
  tenant_id varchar(64) NOT NULL,
  seq bigint GENERATED ALWAYS AS IDENTITY,
  session_id varchar(128) NOT NULL,
  source_version bigint NOT NULL,
  actor_id varchar(128) NOT NULL,
  kind text NOT NULL,
  request_id text NOT NULL,
  record jsonb NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY(tenant_id,seq),
  UNIQUE(tenant_id,session_id,source_version,request_id)
);
CREATE INDEX mastery_recovery_current ON mastery_recovery_events(tenant_id,session_id,source_version,seq DESC);
ALTER TABLE mastery_recovery_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE mastery_recovery_events FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mastery_recovery_events USING (tenant_id=current_setting('app.tenant_id',true))
 WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON mastery_recovery_events TO app_rw;
GRANT USAGE,SELECT ON SEQUENCE mastery_recovery_events_seq_seq TO app_rw;
