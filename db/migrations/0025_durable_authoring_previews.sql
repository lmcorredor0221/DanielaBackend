-- Preview progress is private to its teacher and survives service restarts.
CREATE TABLE authoring_preview_sessions (
 tenant_id VARCHAR(64) NOT NULL, id VARCHAR(64) NOT NULL,
 teacher_id VARCHAR(64) NOT NULL, draft_id VARCHAR(64) NOT NULL,
 purpose VARCHAR(16) NOT NULL DEFAULT 'INTERACTIVE' CHECK(purpose IN ('INTERACTIVE','QA')),
 version INTEGER NOT NULL CHECK(version>0), state JSONB NOT NULL,
 created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL,
 PRIMARY KEY(tenant_id,id),
 FOREIGN KEY(tenant_id,draft_id) REFERENCES workshop_drafts(tenant_id,id)
);
CREATE TABLE authoring_preview_requests (
 tenant_id VARCHAR(64) NOT NULL, preview_id VARCHAR(64) NOT NULL,
 request_id VARCHAR(128) NOT NULL, actor_id VARCHAR(64) NOT NULL,
 request_hash VARCHAR(64) NOT NULL, result JSONB NOT NULL,
 PRIMARY KEY(tenant_id,preview_id,request_id),
 FOREIGN KEY(tenant_id,preview_id) REFERENCES authoring_preview_sessions(tenant_id,id)
);
ALTER TABLE authoring_preview_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE authoring_preview_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE authoring_preview_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE authoring_preview_requests FORCE ROW LEVEL SECURITY;
CREATE POLICY authoring_preview_sessions_tenant ON authoring_preview_sessions
 USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
CREATE POLICY authoring_preview_requests_tenant ON authoring_preview_requests
 USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE ON authoring_preview_sessions TO app_rw;
GRANT SELECT,INSERT ON authoring_preview_requests TO app_rw;
CREATE INDEX authoring_preview_sessions_draft ON authoring_preview_sessions(tenant_id,draft_id,teacher_id,updated_at DESC);
