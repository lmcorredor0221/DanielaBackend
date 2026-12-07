-- Additive rollout: published v1 configurations keep their original state rules.
ALTER TABLE workshop_item_results DROP CONSTRAINT workshop_item_results_status_check;
ALTER TABLE workshop_item_results ADD CONSTRAINT workshop_item_results_status_check CHECK
 (status IN ('AWAITING_INITIAL_RESPONSE','HELP_REQUESTED','AWAITING_ASSISTED_RESPONSE','AWAITING_REVISION','CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED'));

ALTER TABLE workshop_item_responses ADD COLUMN attempt_number INTEGER;
WITH numbered AS (
 SELECT tenant_id,id,row_number() OVER(PARTITION BY tenant_id,session_id,item_id ORDER BY created_at,id)::int AS n
 FROM workshop_item_responses
) UPDATE workshop_item_responses r SET attempt_number=n.n FROM numbered n WHERE r.tenant_id=n.tenant_id AND r.id=n.id;
ALTER TABLE workshop_item_responses ALTER COLUMN attempt_number SET NOT NULL;
ALTER TABLE workshop_item_responses ADD CONSTRAINT workshop_response_attempt_positive CHECK(attempt_number>0);
DO $$ DECLARE entry RECORD; BEGIN
 FOR entry IN SELECT c.conname FROM pg_constraint c
 WHERE c.conrelid='workshop_item_responses'::regclass AND c.contype='u'
 AND (SELECT array_agg(a.attname::text ORDER BY k.ordinality) FROM unnest(c.conkey) WITH ORDINALITY k(attnum,ordinality)
 JOIN pg_attribute a ON a.attrelid=c.conrelid AND a.attnum=k.attnum)
 = ARRAY['tenant_id','session_id','item_id','cycle_index']::text[]
 LOOP EXECUTE format('ALTER TABLE workshop_item_responses DROP CONSTRAINT %I',entry.conname); END LOOP;
END $$;
ALTER TABLE workshop_item_responses ADD CONSTRAINT workshop_response_attempt_unique UNIQUE(tenant_id,session_id,item_id,attempt_number);
CREATE FUNCTION fill_workshop_response_attempt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.attempt_number IS NULL THEN
  SELECT coalesce(max(attempt_number),0)+1 INTO NEW.attempt_number FROM workshop_item_responses
  WHERE tenant_id=NEW.tenant_id AND session_id=NEW.session_id AND item_id=NEW.item_id;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER workshop_response_attempt BEFORE INSERT ON workshop_item_responses FOR EACH ROW EXECUTE FUNCTION fill_workshop_response_attempt();

CREATE TABLE authoring_preview_audits (
 tenant_id VARCHAR(64) NOT NULL, id VARCHAR(64) NOT NULL, teacher_id VARCHAR(64) NOT NULL,
 draft_id VARCHAR(64) NOT NULL, draft_revision INTEGER NOT NULL, item_id VARCHAR(64) NOT NULL,
 request_key VARCHAR(128) NOT NULL, payload JSONB NOT NULL, created_at BIGINT NOT NULL, expires_at BIGINT NOT NULL,
 PRIMARY KEY(tenant_id,id), UNIQUE(tenant_id,request_key),
 FOREIGN KEY(tenant_id,draft_id) REFERENCES workshop_drafts(tenant_id,id)
);
ALTER TABLE authoring_preview_audits ENABLE ROW LEVEL SECURITY;
ALTER TABLE authoring_preview_audits FORCE ROW LEVEL SECURITY;
CREATE POLICY authoring_preview_audits_tenant ON authoring_preview_audits
 USING(tenant_id=current_setting('app.tenant_id',true)) WITH CHECK(tenant_id=current_setting('app.tenant_id',true));
GRANT SELECT,INSERT,DELETE ON authoring_preview_audits TO app_rw;
CREATE INDEX authoring_preview_audits_expiry ON authoring_preview_audits(expires_at);
