-- Optional, derived indexes. Does not alter original chunks, documents or sessions.
CREATE INDEX IF NOT EXISTS idx_chunk_embeddings_artifact_scope
  ON knowledge_chunk_embeddings(tenant_id,subject_id,profile_id,input_hash,source_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_vectors_hnsw
  ON knowledge_embedding_vectors USING hnsw (embedding vector_cosine_ops)
  WITH (m=16, ef_construction=128);
