-- Resolve trigger records per table: sources have no source_id field.
CREATE OR REPLACE FUNCTION queue_course_embedding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sid VARCHAR(64); course VARCHAR(64); auto_index BOOLEAN; queued VARCHAR(64);
BEGIN
 IF TG_TABLE_NAME='knowledge_chunks' THEN
   sid := NEW.source_id;
 ELSE
   sid := NEW.id;
 END IF;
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
