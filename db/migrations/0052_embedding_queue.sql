-- All ingestion paths share this transactional hook. No LLM, file copy or parsing here.
CREATE FUNCTION queue_course_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid VARCHAR(64); course VARCHAR(64); auto_index BOOLEAN; queued VARCHAR(64);
BEGIN
 sid := CASE WHEN TG_TABLE_NAME='knowledge_chunks' THEN NEW.source_id ELSE NEW.id END;
 SELECT subject_id INTO course FROM knowledge_sources WHERE tenant_id=NEW.tenant_id AND id=sid AND verified=TRUE AND source_status='ACTIVE';
 IF course IS NULL THEN RETURN NEW; END IF;
 SELECT COALESCE((policy->>'autoIndex')::boolean,FALSE) INTO auto_index FROM knowledge_retrieval_policies
   WHERE tenant_id=NEW.tenant_id AND scope_id IN(course,'*') ORDER BY (scope_id=course) DESC LIMIT 1;
 IF NOT COALESCE(auto_index,FALSE) THEN RETURN NEW; END IF;
 INSERT INTO knowledge_embedding_runs(tenant_id,subject_id,source_id,profile_id,updated_at)
   VALUES(NEW.tenant_id,course,sid,'e5-small-614241f-int8-v1',(extract(epoch FROM clock_timestamp())*1000)::bigint)
   ON CONFLICT(tenant_id,subject_id,source_id,profile_id) DO UPDATE SET status='QUEUED',error_code=NULL,updated_at=excluded.updated_at
     WHERE knowledge_embedding_runs.status IN('READY','FAILED') RETURNING source_id INTO queued;
 IF queued IS NOT NULL THEN
   INSERT INTO outbox_events(id,tenant_id,event_type,payload,status,created_at,retry_count)
     VALUES('evt_'||gen_random_uuid(),NEW.tenant_id,'knowledge_embedding',jsonb_build_object('tenantId',NEW.tenant_id,'subjectId',course,'sourceId',sid),
       'PENDING',(extract(epoch FROM clock_timestamp())*1000)::bigint,0);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER knowledge_chunk_embedding_queue AFTER INSERT OR UPDATE OF content ON knowledge_chunks FOR EACH ROW EXECUTE FUNCTION queue_course_embedding();
CREATE TRIGGER knowledge_verified_embedding_queue AFTER UPDATE OF verified ON knowledge_sources FOR EACH ROW WHEN(NEW.verified AND NOT OLD.verified) EXECUTE FUNCTION queue_course_embedding();
