ALTER TABLE knowledge_embedding_runs DROP CONSTRAINT knowledge_embedding_runs_status_check;
ALTER TABLE knowledge_embedding_runs ADD CONSTRAINT knowledge_embedding_runs_status_check
  CHECK(status IN('QUEUED','RUNNING','PAUSED','READY','FAILED','CANCELLED'));
