-- Teacher-approved group instructions. Each delivery still belongs to one plan.
CREATE TABLE map_reinforcements (
 tenant_id VARCHAR(64) NOT NULL,
 id VARCHAR(64) NOT NULL,
 teacher_id VARCHAR(64) NOT NULL,
 section_id VARCHAR(64) NOT NULL,
 cut_id VARCHAR(128) NOT NULL,
 focus_id TEXT NOT NULL,
 proposal JSONB NOT NULL,
 request_hash VARCHAR(64) NOT NULL,
 approval_hash VARCHAR(64),
 created_at BIGINT NOT NULL,
 approved_at BIGINT,
 PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,teacher_id) REFERENCES users(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,section_id) REFERENCES class_sections(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX map_reinforcements_context ON map_reinforcements(tenant_id,section_id,teacher_id,created_at DESC);
CREATE TABLE map_reinforcement_deliveries (
 tenant_id VARCHAR(64) NOT NULL,
 batch_id VARCHAR(64) NOT NULL,
 plan_id VARCHAR(64) NOT NULL,
 source_revision INTEGER NOT NULL,
 student_id VARCHAR(64) NOT NULL,
 resource VARCHAR(12) NOT NULL CHECK(resource IN ('workshop','tutor')),
 status VARCHAR(12) NOT NULL CHECK(status IN ('PENDING','RUNNING','FAILED','ASSIGNED')),
 token VARCHAR(64),
 updated_at BIGINT NOT NULL,
 resource_id VARCHAR(128),
 assignment_id VARCHAR(128),
 message TEXT,
 PRIMARY KEY(tenant_id,plan_id,source_revision,resource),
 FOREIGN KEY(tenant_id,batch_id) REFERENCES map_reinforcements(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,plan_id) REFERENCES remediation_plans(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX map_delivery_batch ON map_reinforcement_deliveries(tenant_id,batch_id);
ALTER TABLE map_reinforcements ENABLE ROW LEVEL SECURITY;
ALTER TABLE map_reinforcements FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON map_reinforcements USING (tenant_id=current_setting('app.tenant_id',true)) WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
ALTER TABLE map_reinforcement_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE map_reinforcement_deliveries FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON map_reinforcement_deliveries USING (tenant_id=current_setting('app.tenant_id',true)) WITH CHECK (tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON map_reinforcements,map_reinforcement_deliveries TO app_rw;
