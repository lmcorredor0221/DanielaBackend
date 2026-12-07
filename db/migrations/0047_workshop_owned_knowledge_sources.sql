-- Workshop source documents can be owned by a workshop draft without requiring
-- a default/active tutor profile. Existing tutor-owned rows remain unchanged.
ALTER TABLE workshop_drafts
  ADD CONSTRAINT uq_workshop_draft_tenant_subject_id UNIQUE (tenant_id,subject_id,id);

ALTER TABLE knowledge_sources
  ALTER COLUMN tutor_profile_id DROP NOT NULL,
  ADD COLUMN owner_draft_id VARCHAR(64),
  ADD CONSTRAINT chk_knowledge_source_single_owner
    CHECK ((tutor_profile_id IS NOT NULL) <> (owner_draft_id IS NOT NULL)),
  ADD CONSTRAINT fk_knowledge_source_owner_draft
    FOREIGN KEY (tenant_id,subject_id,owner_draft_id)
    REFERENCES workshop_drafts(tenant_id,subject_id,id) ON DELETE RESTRICT;

ALTER TABLE knowledge_source_bindings
  DROP CONSTRAINT chk_knowledge_binding_owner,
  DROP CONSTRAINT fk_knowledge_binding_draft,
  ADD CONSTRAINT chk_knowledge_binding_owner
    CHECK (binding_type<>'OWNER' OR ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL))),
  ADD CONSTRAINT fk_knowledge_binding_draft
    FOREIGN KEY (tenant_id,subject_id,draft_id)
    REFERENCES workshop_drafts(tenant_id,subject_id,id) ON DELETE CASCADE;

CREATE UNIQUE INDEX uq_knowledge_binding_single_owner
  ON knowledge_source_bindings(tenant_id,subject_id,source_id)
  WHERE binding_type='OWNER';
CREATE INDEX idx_knowledge_source_owner_draft
  ON knowledge_sources(tenant_id,subject_id,owner_draft_id)
  WHERE owner_draft_id IS NOT NULL;

-- Ensure the OWNER binding agrees with the source's direct owner in either
-- direction. Deferred checks allow source and binding to be inserted atomically.
CREATE OR REPLACE FUNCTION validate_knowledge_source_owner_binding()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  v_tenant_id VARCHAR(64);
  v_subject_id VARCHAR(64);
  v_source_id VARCHAR(64);
  v_tutor_profile_id VARCHAR(64);
  v_owner_draft_id VARCHAR(64);
  v_binding_tutor_id VARCHAR(64);
  v_binding_draft_id VARCHAR(64);
BEGIN
  IF TG_TABLE_NAME='knowledge_sources' THEN
    v_tenant_id:=NEW.tenant_id; v_subject_id:=NEW.subject_id; v_source_id:=NEW.id;
    v_tutor_profile_id:=NEW.tutor_profile_id; v_owner_draft_id:=NEW.owner_draft_id;
  ELSE
    IF NEW.binding_type<>'OWNER' THEN RETURN NEW; END IF;
    v_tenant_id:=NEW.tenant_id; v_subject_id:=NEW.subject_id; v_source_id:=NEW.source_id;
    v_tutor_profile_id:=NEW.tutor_profile_id; v_owner_draft_id:=NEW.draft_id;
    SELECT tutor_profile_id,owner_draft_id INTO v_binding_tutor_id,v_binding_draft_id
      FROM knowledge_sources
      WHERE tenant_id=v_tenant_id AND subject_id=v_subject_id AND id=v_source_id;
    IF NOT FOUND OR v_binding_tutor_id IS DISTINCT FROM v_tutor_profile_id
      OR v_binding_draft_id IS DISTINCT FROM v_owner_draft_id THEN
      RAISE EXCEPTION 'Knowledge source OWNER binding does not match direct source ownership'
        USING ERRCODE='23514', CONSTRAINT='chk_knowledge_source_owner_binding_matches';
    END IF;
    RETURN NEW;
  END IF;

  SELECT tutor_profile_id,draft_id INTO v_binding_tutor_id,v_binding_draft_id
    FROM knowledge_source_bindings
    WHERE tenant_id=v_tenant_id AND subject_id=v_subject_id AND source_id=v_source_id AND binding_type='OWNER';
  IF NOT FOUND OR v_binding_tutor_id IS DISTINCT FROM v_tutor_profile_id
    OR v_binding_draft_id IS DISTINCT FROM v_owner_draft_id THEN
    RAISE EXCEPTION 'Knowledge source must have one matching OWNER binding'
      USING ERRCODE='23514', CONSTRAINT='chk_knowledge_source_owner_binding_matches';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_knowledge_source_owner_binding ON knowledge_sources;
CREATE CONSTRAINT TRIGGER trg_knowledge_source_owner_binding
  AFTER INSERT OR UPDATE ON knowledge_sources DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_knowledge_source_owner_binding();

DROP TRIGGER IF EXISTS trg_knowledge_binding_owner_matches ON knowledge_source_bindings;
CREATE CONSTRAINT TRIGGER trg_knowledge_binding_owner_matches
  AFTER INSERT OR UPDATE ON knowledge_source_bindings DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_knowledge_source_owner_binding();

GRANT SELECT,INSERT,UPDATE,DELETE ON knowledge_sources,knowledge_source_bindings TO app_rw;
