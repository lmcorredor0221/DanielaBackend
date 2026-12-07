-- HA07a: academic-offering bindings reference immutable knowledge sources.
-- Existing subject-wide records remain legacy (offering_id IS NULL).
ALTER TABLE knowledge_source_bindings
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN pinned_content_hash CHAR(64),
  ADD COLUMN binding_status VARCHAR(16) NOT NULL DEFAULT 'ACTIVE';

ALTER TABLE knowledge_source_bindings
  ADD CONSTRAINT knowledge_binding_status_mt_ha07a_ck
    CHECK (binding_status IN ('ACTIVE','REVOKED')),
  ADD CONSTRAINT knowledge_binding_pin_mt_ha07a_ck
    CHECK (pinned_content_hash IS NULL OR pinned_content_hash ~ '^[0-9a-f]{64}$'),
  ADD CONSTRAINT knowledge_binding_offering_mt_ha07a_fk
    FOREIGN KEY (tenant_id,offering_id,subject_id)
    REFERENCES subject_offerings (tenant_id,id,subject_id) ON DELETE RESTRICT,
  DROP CONSTRAINT chk_knowledge_binding_target,
  ADD CONSTRAINT chk_knowledge_binding_target CHECK (
    (binding_type='OWNER' AND offering_id IS NULL AND (
      (tutor_profile_id IS NULL AND draft_id IS NULL)
      OR ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL))
    ))
    OR (binding_type='REFERENCE' AND (
      ((tutor_profile_id IS NOT NULL) <> (draft_id IS NOT NULL))
      OR (tutor_profile_id IS NULL AND draft_id IS NULL AND offering_id IS NOT NULL)
    ))
  );

CREATE UNIQUE INDEX uq_knowledge_binding_offering_mt_ha07a_uq
  ON knowledge_source_bindings (tenant_id,subject_id,source_id,offering_id)
  WHERE binding_type='REFERENCE' AND offering_id IS NOT NULL
    AND tutor_profile_id IS NULL AND draft_id IS NULL;
DROP INDEX uq_knowledge_binding_tutor;
DROP INDEX uq_knowledge_binding_draft;
CREATE UNIQUE INDEX uq_knowledge_binding_tutor
  ON knowledge_source_bindings(tenant_id,subject_id,source_id,tutor_profile_id,binding_type,(COALESCE(offering_id,'')))
  WHERE tutor_profile_id IS NOT NULL;
CREATE UNIQUE INDEX uq_knowledge_binding_draft
  ON knowledge_source_bindings(tenant_id,subject_id,source_id,draft_id,binding_type,(COALESCE(offering_id,'')))
  WHERE draft_id IS NOT NULL;
CREATE INDEX knowledge_binding_retrieval_mt_ha07a_idx
  ON knowledge_source_bindings (tenant_id,subject_id,offering_id,source_id,binding_status)
  WHERE binding_type='REFERENCE' AND offering_id IS NOT NULL;

CREATE OR REPLACE FUNCTION validate_knowledge_offering_binding_mt_ha07a()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source_hash CHAR(64);
  target_offering VARCHAR(64);
BEGIN
  IF NEW.offering_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.binding_type <> 'REFERENCE' THEN
    RAISE EXCEPTION 'Only REFERENCE bindings may be scoped to an academic offering'
      USING ERRCODE='23514', CONSTRAINT='knowledge_binding_offering_type_mt_ha07a_ck';
  END IF;

  SELECT content_hash INTO source_hash FROM knowledge_sources
    WHERE tenant_id=NEW.tenant_id AND subject_id=NEW.subject_id AND id=NEW.source_id;
  IF NOT FOUND OR source_hash IS NULL OR NEW.pinned_content_hash IS DISTINCT FROM source_hash THEN
    RAISE EXCEPTION 'Offering binding must pin the current verified source content hash'
      USING ERRCODE='23514', CONSTRAINT='knowledge_binding_pin_matches_source_mt_ha07a_ck';
  END IF;

  IF NEW.draft_id IS NOT NULL THEN
    SELECT offering_id INTO target_offering FROM workshop_drafts
      WHERE tenant_id=NEW.tenant_id AND subject_id=NEW.subject_id AND id=NEW.draft_id;
    IF NOT FOUND OR target_offering IS DISTINCT FROM NEW.offering_id THEN
      RAISE EXCEPTION 'Draft binding offering does not match its consumer'
        USING ERRCODE='23514', CONSTRAINT='knowledge_binding_draft_offering_mt_ha07a_ck';
    END IF;
  ELSIF NEW.tutor_profile_id IS NOT NULL THEN
    SELECT offering_id INTO target_offering FROM subject_tutor_profiles
      WHERE tenant_id=NEW.tenant_id AND subject_id=NEW.subject_id AND id=NEW.tutor_profile_id;
    IF NOT FOUND OR target_offering IS DISTINCT FROM NEW.offering_id THEN
      RAISE EXCEPTION 'Tutor binding offering does not match its consumer'
        USING ERRCODE='23514', CONSTRAINT='knowledge_binding_tutor_offering_mt_ha07a_ck';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_validate_knowledge_offering_binding_mt_ha07a
  BEFORE INSERT OR UPDATE OF tenant_id,subject_id,source_id,offering_id,pinned_content_hash,binding_type,draft_id,tutor_profile_id
  ON knowledge_source_bindings
  FOR EACH ROW EXECUTE FUNCTION validate_knowledge_offering_binding_mt_ha07a();

CREATE OR REPLACE FUNCTION prevent_pinned_knowledge_content_change_mt_ha07a()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.content_hash IS DISTINCT FROM OLD.content_hash AND EXISTS (
    SELECT 1 FROM knowledge_source_bindings b
    WHERE b.tenant_id=OLD.tenant_id AND b.subject_id=OLD.subject_id AND b.source_id=OLD.id
      AND b.offering_id IS NOT NULL AND b.pinned_content_hash=OLD.content_hash
  ) THEN
    RAISE EXCEPTION 'Pinned source content is immutable; create a new source revision'
      USING ERRCODE='23514', CONSTRAINT='knowledge_source_pinned_hash_immutable_mt_ha07a_ck';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_knowledge_source_pinned_hash_immutable_mt_ha07a
  BEFORE UPDATE OF content_hash ON knowledge_sources
  FOR EACH ROW EXECUTE FUNCTION prevent_pinned_knowledge_content_change_mt_ha07a();

-- The existing course/tenant policy remains the fallback for legacy; scoped
-- settings have their own FK-backed key and never rewrite a frozen session.
ALTER TABLE knowledge_retrieval_policies
  ADD COLUMN offering_id VARCHAR(64),
  ADD COLUMN offering_subject_id VARCHAR(64),
  ADD CONSTRAINT knowledge_retrieval_policy_offering_mt_ha07a_fk
    FOREIGN KEY (tenant_id,offering_id,offering_subject_id)
    REFERENCES subject_offerings (tenant_id,id,subject_id) ON DELETE RESTRICT,
  ADD CONSTRAINT knowledge_retrieval_policy_offer_scope_mt_ha07a_ck
    CHECK ((offering_id IS NULL AND offering_subject_id IS NULL)
      OR (offering_id IS NOT NULL AND offering_subject_id IS NOT NULL AND scope_id='OFFER:'||offering_id));
CREATE UNIQUE INDEX knowledge_retrieval_policy_offer_mt_ha07a_uq
  ON knowledge_retrieval_policies (tenant_id,offering_id) WHERE offering_id IS NOT NULL;

ALTER TABLE knowledge_retrieval_sessions
  ADD COLUMN offering_id VARCHAR(64),
  ADD CONSTRAINT knowledge_retrieval_session_offering_mt_ha07a_fk
    FOREIGN KEY (tenant_id,offering_id,subject_id)
    REFERENCES subject_offerings (tenant_id,id,subject_id) ON DELETE RESTRICT;
CREATE INDEX knowledge_retrieval_session_offer_mt_ha07a_idx
  ON knowledge_retrieval_sessions (tenant_id,offering_id,subject_id,session_key)
  WHERE offering_id IS NOT NULL;

ALTER TABLE knowledge_retrieval_snapshots
  ADD COLUMN offering_id VARCHAR(64),
  ADD CONSTRAINT knowledge_retrieval_snapshot_offering_mt_ha07a_fk
    FOREIGN KEY (tenant_id,offering_id,subject_id)
    REFERENCES subject_offerings (tenant_id,id,subject_id) ON DELETE RESTRICT;
CREATE INDEX knowledge_retrieval_snapshot_offer_mt_ha07a_idx
  ON knowledge_retrieval_snapshots (tenant_id,offering_id,subject_id,session_key,query_hash)
  WHERE offering_id IS NOT NULL;

-- File extraction is a durable course operation. Preserve the target edition
-- through retries so the completed source receives the same scoped binding.
ALTER TABLE knowledge_ingestions
  ADD COLUMN offering_id VARCHAR(64),
  ADD CONSTRAINT knowledge_ingestion_offering_mt_ha07a_fk
    FOREIGN KEY (tenant_id,offering_id,subject_id)
    REFERENCES subject_offerings (tenant_id,id,subject_id) ON DELETE RESTRICT;
CREATE INDEX knowledge_ingestion_offering_mt_ha07a_idx
  ON knowledge_ingestions (tenant_id,offering_id,subject_id,status,updated_at DESC)
  WHERE offering_id IS NOT NULL;
