-- Explicitly installed separately: a deployment without vector still supports lexical RAG.
-- Failure rolls back and never records this migration as applied.
CREATE EXTENSION IF NOT EXISTS vector;
CREATE TABLE knowledge_embedding_vectors (
 tenant_id VARCHAR(64) NOT NULL, subject_id VARCHAR(64) NOT NULL,
 profile_id TEXT NOT NULL, input_hash TEXT NOT NULL, embedding vector(384) NOT NULL,
 PRIMARY KEY(tenant_id,subject_id,profile_id,input_hash),
 FOREIGN KEY(tenant_id,subject_id,profile_id,input_hash) REFERENCES knowledge_embedding_artifacts(tenant_id,subject_id,profile_id,input_hash) ON DELETE CASCADE
);
ALTER TABLE knowledge_embedding_vectors ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_embedding_vectors FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_embedding_vectors USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_embedding_vectors TO app_rw;
-- Exact distance over the authorized subset first; no global ANN recall loss under filters.
