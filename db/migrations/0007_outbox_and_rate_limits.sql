-- 0007_outbox_and_rate_limits.sql
-- Columnas adicionales para reintentos en outbox_events y tabla para rate limit centralizado en Postgres

ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS last_error TEXT;

CREATE TABLE IF NOT EXISTS rate_limits (
    key VARCHAR(255) PRIMARY KEY,
    count INTEGER NOT NULL,
    reset_at BIGINT NOT NULL
);
