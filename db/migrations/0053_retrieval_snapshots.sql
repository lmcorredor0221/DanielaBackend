-- Store references/offsets rather than another copy of document text.
CREATE TABLE knowledge_retrieval_snapshots (
 tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id), subject_id VARCHAR(64) NOT NULL,
 session_key TEXT NOT NULL, query_hash TEXT NOT NULL, references_json JSONB NOT NULL,
 metadata JSONB NOT NULL, created_at BIGINT NOT NULL,
 PRIMARY KEY(tenant_id,subject_id,session_key,query_hash)
);
ALTER TABLE knowledge_retrieval_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE knowledge_retrieval_snapshots FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON knowledge_retrieval_snapshots USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_retrieval_snapshots TO app_rw;

-- Derived indexes follow authorized source deletion; they must not break existing retention.
DO $$ DECLARE r RECORD; BEGIN
 FOR r IN SELECT c.conname,c.conrelid::regclass AS tab,pg_get_constraintdef(c.oid) AS def
   FROM pg_constraint c WHERE c.contype='f' AND c.confdeltype='r'
   AND c.conrelid IN('knowledge_embedding_runs'::regclass,'knowledge_embedding_artifacts'::regclass,'knowledge_chunk_embeddings'::regclass)
 LOOP
  EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I',r.tab,r.conname);
  EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I %s',r.tab,r.conname,replace(r.def,'ON DELETE RESTRICT','ON DELETE CASCADE'));
 END LOOP;
END $$;
