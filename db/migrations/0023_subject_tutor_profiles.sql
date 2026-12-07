-- Tutor por asignatura: perfiles versionados, fuentes propias y conversaciones fijadas.
-- Migra el singleton y el historial sin eliminar ni reinterpretar su contenido.

CREATE UNIQUE INDEX IF NOT EXISTS uq_subjects_tenant_id ON subjects(tenant_id, id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_users_tenant_id ON users(tenant_id, id);

CREATE TABLE subject_tutor_profiles (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL,
    name VARCHAR(120) NOT NULL,
    status VARCHAR(16) NOT NULL CHECK (status IN ('DRAFT', 'ACTIVE', 'ARCHIVED')),
    is_default BOOLEAN NOT NULL DEFAULT FALSE,
    current_version_number INTEGER NOT NULL DEFAULT 1 CHECK (current_version_number > 0),
    created_by VARCHAR(64),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT uq_tutor_profile_subject_id UNIQUE (tenant_id, subject_id, id),
    CONSTRAINT fk_tutor_profile_subject FOREIGN KEY (tenant_id, subject_id)
      REFERENCES subjects(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_tutor_profile_creator FOREIGN KEY (tenant_id, created_by)
      REFERENCES users(tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE UNIQUE INDEX uq_subject_tutor_default ON subject_tutor_profiles(tenant_id, subject_id) WHERE is_default;
CREATE INDEX idx_subject_tutor_profiles_visible ON subject_tutor_profiles(tenant_id, subject_id, status, name);

CREATE TABLE subject_tutor_profile_versions (
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL,
    profile_id VARCHAR(64) NOT NULL,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    config JSONB NOT NULL,
    created_by VARCHAR(64),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, subject_id, profile_id, version_number),
    CONSTRAINT fk_tutor_version_profile FOREIGN KEY (tenant_id, subject_id, profile_id)
      REFERENCES subject_tutor_profiles(tenant_id, subject_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_tutor_version_creator FOREIGN KEY (tenant_id, created_by)
      REFERENCES users(tenant_id, id) ON DELETE SET NULL (created_by)
);
CREATE INDEX idx_tutor_versions_created ON subject_tutor_profile_versions(tenant_id, subject_id, profile_id, created_at DESC);

CREATE TABLE subject_tutor_conversations (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL,
    profile_id VARCHAR(64) NOT NULL,
    version_number INTEGER NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    is_current BOOLEAN NOT NULL DEFAULT TRUE,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    CONSTRAINT uq_tutor_conversation_subject_id UNIQUE (tenant_id, subject_id, id),
    CONSTRAINT uq_tutor_conversation_subject_user UNIQUE (tenant_id, subject_id, id, user_id),
    CONSTRAINT fk_tutor_conversation_subject FOREIGN KEY (tenant_id, subject_id)
      REFERENCES subjects(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_tutor_conversation_version FOREIGN KEY (tenant_id, subject_id, profile_id, version_number)
      REFERENCES subject_tutor_profile_versions(tenant_id, subject_id, profile_id, version_number),
    CONSTRAINT fk_tutor_conversation_user FOREIGN KEY (tenant_id, user_id)
      REFERENCES users(tenant_id, id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX uq_tutor_conversation_current ON subject_tutor_conversations(tenant_id, subject_id, profile_id, user_id)
  WHERE is_current;
CREATE INDEX idx_tutor_conversation_user ON subject_tutor_conversations(tenant_id, subject_id, user_id, updated_at DESC);

-- Every subject gets one stable default profile. Existing invalid/unconfigured JSON
-- is preserved as a draft; valid configured defaults remain active.
INSERT INTO subject_tutor_profiles(id, tenant_id, subject_id, name, status, is_default, current_version_number, created_at, updated_at)
SELECT 'stp_' || substr(md5(s.tenant_id || ':' || s.id), 1, 32), s.tenant_id, s.id, 'Daniela',
       CASE WHEN s.tutor_config->>'knowledgeMode' IN ('STRICT_DOCS','HYBRID','AI_ONLY') THEN 'ACTIVE' ELSE 'DRAFT' END,
       TRUE, 1, (extract(epoch FROM clock_timestamp()) * 1000)::bigint,
       (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM subjects s
ON CONFLICT (id) DO NOTHING;

INSERT INTO subject_tutor_profile_versions(tenant_id, subject_id, profile_id, version_number, config, created_at)
SELECT s.tenant_id, s.id, p.id, 1, COALESCE(s.tutor_config, '{}'::jsonb),
       (extract(epoch FROM clock_timestamp()) * 1000)::bigint
FROM subjects s
JOIN subject_tutor_profiles p ON p.tenant_id=s.tenant_id AND p.subject_id=s.id AND p.is_default
ON CONFLICT (tenant_id, subject_id, profile_id, version_number) DO NOTHING;

-- New academic subjects created after this migration also receive their default tutor.
CREATE OR REPLACE FUNCTION create_default_subject_tutor_profile() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  default_profile_id VARCHAR(64) := 'stp_' || substr(md5(NEW.tenant_id || ':' || NEW.id), 1, 32);
  now_ms BIGINT := (extract(epoch FROM clock_timestamp()) * 1000)::bigint;
BEGIN
  PERFORM set_config('app.tenant_id', NEW.tenant_id, true);
  PERFORM set_config('app.current_tenant_id', NEW.tenant_id, true);
  INSERT INTO subject_tutor_profiles(id,tenant_id,subject_id,name,status,is_default,current_version_number,created_at,updated_at)
    VALUES(default_profile_id,NEW.tenant_id,NEW.id,'Daniela',
      CASE WHEN NEW.tutor_config->>'knowledgeMode' IN ('STRICT_DOCS','HYBRID','AI_ONLY') THEN 'ACTIVE' ELSE 'DRAFT' END,
      TRUE,1,now_ms,now_ms)
    ON CONFLICT (id) DO NOTHING;
  INSERT INTO subject_tutor_profile_versions(tenant_id,subject_id,profile_id,version_number,config,created_at)
    VALUES(NEW.tenant_id,NEW.id,default_profile_id,1,COALESCE(NEW.tutor_config,'{}'::jsonb),now_ms)
    ON CONFLICT (tenant_id,subject_id,profile_id,version_number) DO NOTHING;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_subject_default_tutor_profile ON subjects;
CREATE TRIGGER trg_subject_default_tutor_profile AFTER INSERT ON subjects
  FOR EACH ROW EXECUTE FUNCTION create_default_subject_tutor_profile();

ALTER TABLE knowledge_sources ADD COLUMN tutor_profile_id VARCHAR(64);
UPDATE knowledge_sources source
SET tutor_profile_id=profile.id
FROM subject_tutor_profiles profile
WHERE profile.tenant_id=source.tenant_id AND profile.subject_id=source.subject_id AND profile.is_default;
ALTER TABLE knowledge_sources ALTER COLUMN tutor_profile_id SET NOT NULL;
ALTER TABLE knowledge_sources ADD CONSTRAINT fk_knowledge_source_tutor_profile
  FOREIGN KEY (tenant_id, subject_id, tutor_profile_id)
  REFERENCES subject_tutor_profiles(tenant_id, subject_id, id) ON DELETE CASCADE;
CREATE INDEX idx_knowledge_sources_tutor ON knowledge_sources(tenant_id, subject_id, tutor_profile_id, verified);

ALTER TABLE subject_tutor_messages ADD COLUMN conversation_id VARCHAR(64);
INSERT INTO subject_tutor_conversations(id, tenant_id, subject_id, profile_id, version_number, user_id, is_current, created_at, updated_at)
SELECT 'stc_legacy_' || substr(md5(m.tenant_id || ':' || m.subject_id || ':' || m.user_id), 1, 24),
       m.tenant_id, m.subject_id, p.id, 1, m.user_id, TRUE, min(m.created_at), max(m.created_at)
FROM subject_tutor_messages m
JOIN subject_tutor_profiles p ON p.tenant_id=m.tenant_id AND p.subject_id=m.subject_id AND p.is_default
GROUP BY m.tenant_id, m.subject_id, m.user_id, p.id
ON CONFLICT (id) DO NOTHING;
UPDATE subject_tutor_messages m
SET conversation_id='stc_legacy_' || substr(md5(m.tenant_id || ':' || m.subject_id || ':' || m.user_id), 1, 24)
WHERE conversation_id IS NULL;
ALTER TABLE subject_tutor_messages ALTER COLUMN conversation_id SET NOT NULL;
ALTER TABLE subject_tutor_messages ADD CONSTRAINT fk_tutor_message_conversation
  FOREIGN KEY (tenant_id, subject_id, conversation_id, user_id)
  REFERENCES subject_tutor_conversations(tenant_id, subject_id, id, user_id) ON DELETE CASCADE;
CREATE INDEX idx_tutor_messages_conversation ON subject_tutor_messages(tenant_id, subject_id, conversation_id, created_at, id);

ALTER TABLE subject_tutor_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subject_tutor_profiles
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
ALTER TABLE subject_tutor_profile_versions ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_profile_versions FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subject_tutor_profile_versions
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));
ALTER TABLE subject_tutor_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE subject_tutor_conversations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON subject_tutor_conversations
  USING (tenant_id = current_setting('app.tenant_id', true))
  WITH CHECK (tenant_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_profiles TO app_rw;
GRANT SELECT, INSERT ON subject_tutor_profile_versions TO app_rw;
REVOKE UPDATE, DELETE ON subject_tutor_profile_versions FROM app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_conversations TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON knowledge_sources TO app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON subject_tutor_messages TO app_rw;
