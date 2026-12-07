-- Optional search infrastructure; no academic rows or source identifiers change.
CREATE TABLE knowledge_embedding_profiles (
 id TEXT PRIMARY KEY, dimensions INT NOT NULL CHECK(dimensions=384), specification JSONB NOT NULL
);
INSERT INTO knowledge_embedding_profiles VALUES ('e5-small-614241f-int8-v1',384,
 '{"model":"intfloat/multilingual-e5-small","revision":"614241f622f53c4eeff9890bdc4f31cfecc418b3","onnxSha256":"dd476dd0c2514e9b9be83aeb3853fac0763e0bdf4a71645407587d77c48a2d88","tokenizerSha256":"0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39","pooling":"masked_mean","normalization":"l2","quantization":"qint8","windowTokens":384,"overlapTokens":48,"queryTokens":256,"prefixes":["query: ","passage: "],"offsets":"utf16"}');
GRANT SELECT ON knowledge_embedding_profiles TO app_rw;

CREATE TABLE knowledge_retrieval_policies (
 tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id), scope_id TEXT NOT NULL,
 revision INT NOT NULL DEFAULT 1, policy JSONB NOT NULL, activated_at BIGINT NOT NULL,
 updated_by VARCHAR(64) NOT NULL, PRIMARY KEY(tenant_id,scope_id)
);
CREATE TABLE knowledge_retrieval_sessions (
 tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id), session_key TEXT NOT NULL,
 subject_id VARCHAR(64) NOT NULL, policy JSONB NOT NULL, policy_revision INT NOT NULL,
 created_at BIGINT NOT NULL, PRIMARY KEY(tenant_id,session_key)
);
CREATE TABLE knowledge_embedding_runs (
 tenant_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL, source_id VARCHAR(64) NOT NULL,
 profile_id TEXT NOT NULL REFERENCES knowledge_embedding_profiles(id),
 status TEXT NOT NULL DEFAULT 'QUEUED' CHECK(status IN ('QUEUED','RUNNING','PAUSED','READY','FAILED')),
 manifest_hash TEXT, total_chunks INT NOT NULL DEFAULT 0, completed_chunks INT NOT NULL DEFAULT 0,
 lease_token TEXT, lease_until BIGINT, error_code TEXT, updated_at BIGINT NOT NULL,
 PRIMARY KEY(tenant_id,subject_id,source_id,profile_id),
 FOREIGN KEY(tenant_id,subject_id,source_id) REFERENCES knowledge_sources(tenant_id,subject_id,id) ON DELETE RESTRICT
);
CREATE TABLE knowledge_embedding_artifacts (
 tenant_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL,
 profile_id TEXT NOT NULL REFERENCES knowledge_embedding_profiles(id), input_hash TEXT NOT NULL,
 created_at BIGINT NOT NULL, PRIMARY KEY(tenant_id,subject_id,profile_id,input_hash),
 FOREIGN KEY(tenant_id,subject_id) REFERENCES subjects(tenant_id,id) ON DELETE RESTRICT
);
CREATE UNIQUE INDEX uq_knowledge_chunk_source_identity ON knowledge_chunks(tenant_id,source_id,id);
CREATE TABLE knowledge_chunk_embeddings (
 tenant_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL, source_id VARCHAR(64) NOT NULL,
 chunk_id VARCHAR(64) NOT NULL, profile_id TEXT NOT NULL, window_index INT NOT NULL,
 start_offset INT NOT NULL CHECK(start_offset>=0), end_offset INT NOT NULL CHECK(end_offset>start_offset),
 chunk_hash TEXT NOT NULL, input_hash TEXT NOT NULL,
 PRIMARY KEY(tenant_id,chunk_id,profile_id,window_index),
 FOREIGN KEY(tenant_id,source_id,chunk_id) REFERENCES knowledge_chunks(tenant_id,source_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,subject_id,source_id) REFERENCES knowledge_sources(tenant_id,subject_id,id) ON DELETE RESTRICT,
 FOREIGN KEY(tenant_id,subject_id,profile_id,input_hash) REFERENCES knowledge_embedding_artifacts(tenant_id,subject_id,profile_id,input_hash) ON DELETE RESTRICT
);
CREATE INDEX idx_chunk_embeddings_scope ON knowledge_chunk_embeddings(tenant_id,subject_id,source_id,profile_id);
DO $$ DECLARE t TEXT; BEGIN
 FOREACH t IN ARRAY ARRAY['knowledge_retrieval_policies','knowledge_retrieval_sessions','knowledge_embedding_runs','knowledge_embedding_artifacts','knowledge_chunk_embeddings'] LOOP
  EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',t);
  EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY',t);
  EXECUTE format('CREATE POLICY tenant_isolation ON %I USING(tenant_id=current_setting(''app.tenant_id'',true)) WITH CHECK(tenant_id=current_setting(''app.tenant_id'',true))',t);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I TO app_rw',t);
 END LOOP;
END $$;
