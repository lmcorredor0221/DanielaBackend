-- Migración 0004_sessions.sql: Agregar family_id y rotación a auth_sessions

ALTER TABLE auth_sessions
    ADD COLUMN IF NOT EXISTS family_id VARCHAR(64),
    ADD COLUMN IF NOT EXISTS last_used_at BIGINT;

CREATE INDEX IF NOT EXISTS idx_sessions_family ON auth_sessions(tenant_id, family_id);
