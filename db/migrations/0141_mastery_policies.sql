-- Append-only policies. Closed periods resolve their adopted revision.
CREATE TABLE mastery_policies (
  tenant_id varchar(64) NOT NULL,
  revision bigint GENERATED ALWAYS AS IDENTITY,
  period_id varchar(64) NOT NULL DEFAULT '',
  subject_id varchar(64) NOT NULL DEFAULT '',
  section_id varchar(64) NOT NULL DEFAULT '',
  actor_id varchar(64) NOT NULL,
  published boolean NOT NULL,
  settings jsonb NOT NULL,
  delegates jsonb NOT NULL,
  reason text NOT NULL,
  base_revision bigint NOT NULL,
  created_at bigint NOT NULL,
  PRIMARY KEY (tenant_id,revision),
  CHECK ((subject_id='' OR period_id<>'') AND (section_id='' OR subject_id<>''))
);
CREATE INDEX mastery_scope ON mastery_policies(tenant_id,period_id,subject_id,section_id,published,revision DESC);
ALTER TABLE mastery_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE mastery_policies FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON mastery_policies USING (tenant_id=current_setting('app.tenant_id',true))
  WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT ON mastery_policies TO app_rw;
GRANT USAGE,SELECT ON SEQUENCE mastery_policies_revision_seq TO app_rw;
