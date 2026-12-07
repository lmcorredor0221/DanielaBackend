-- Migración 0002_core.sql: Nuevas tablas nucleares, FKs compuestas multi-tenant y campos de evaluación
-- Garantiza aislamiento estricto por tenant_id a nivel de esquema mediante claves compuestas

-- 1. Añadir restricciones UNIQUE compuestas (tenant_id, id) en tablas padre del baseline para permitir FKs compuestas
ALTER TABLE users ADD CONSTRAINT uq_users_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE academic_periods ADD CONSTRAINT uq_academic_periods_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE subjects ADD CONSTRAINT uq_subjects_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE class_sections ADD CONSTRAINT uq_class_sections_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE workshops ADD CONSTRAINT uq_workshops_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE workshop_assignments ADD CONSTRAINT uq_workshop_assignments_tenant_id UNIQUE (tenant_id, id);
ALTER TABLE learning_sessions ADD CONSTRAINT uq_learning_sessions_tenant_id UNIQUE (tenant_id, id);

-- 2. Modificar o extender tablas de evaluación y evidencias
ALTER TABLE final_evaluations
  ADD COLUMN IF NOT EXISTS criterion_results JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN IF NOT EXISTS decision VARCHAR(32) NOT NULL DEFAULT 'PENDING_REVIEW',
  ADD COLUMN IF NOT EXISTS reasons TEXT[] NOT NULL DEFAULT '{}',
  ADD COLUMN IF NOT EXISTS policy_version VARCHAR(32) NOT NULL DEFAULT '1.0.0';

ALTER TABLE evidence_records
  ADD COLUMN IF NOT EXISTS session_turn_ref VARCHAR(64);

-- 3. Tabla auth_identities (vinculación OIDC / local por usuario)
CREATE TABLE IF NOT EXISTS auth_identities (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    provider_type VARCHAR(32) NOT NULL,
    provider_user_id VARCHAR(255) NOT NULL,
    password_hash VARCHAR(255),
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_identities_user FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT uq_identities_provider UNIQUE (tenant_id, provider_type, provider_user_id)
);

-- 4. Tabla auth_sessions (sesiones JWT / Refresh Tokens)
CREATE TABLE IF NOT EXISTS auth_sessions (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    refresh_token_hash VARCHAR(255) NOT NULL,
    user_agent TEXT,
    ip_address VARCHAR(45),
    expires_at BIGINT NOT NULL,
    revoked BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_sessions_user FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);

-- 5. Tablas de Auditoría y Consumo de IA (ai_calls, ai_usage_rollups, ai_price_catalog)
CREATE TABLE IF NOT EXISTS ai_calls (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64),
    session_id VARCHAR(64),
    agent_type VARCHAR(64) NOT NULL,
    provider VARCHAR(32) NOT NULL,
    model VARCHAR(64) NOT NULL,
    input_tokens INTEGER NOT NULL DEFAULT 0,
    output_tokens INTEGER NOT NULL DEFAULT 0,
    cached_tokens INTEGER NOT NULL DEFAULT 0,
    latency_ms INTEGER NOT NULL DEFAULT 0,
    estimated_cost_usd NUMERIC(10, 6) NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_aicalls_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_usage_rollups (
    tenant_id VARCHAR(64) NOT NULL,
    period_ym VARCHAR(7) NOT NULL, -- ej: '2026-11'
    total_calls INTEGER NOT NULL DEFAULT 0,
    total_input_tokens BIGINT NOT NULL DEFAULT 0,
    total_output_tokens BIGINT NOT NULL DEFAULT 0,
    total_cached_tokens BIGINT NOT NULL DEFAULT 0,
    total_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, period_ym),
    CONSTRAINT fk_airollups_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS ai_price_catalog (
    id VARCHAR(64) PRIMARY KEY,
    provider VARCHAR(32) NOT NULL,
    model VARCHAR(64) NOT NULL,
    input_cost_per_m NUMERIC(10, 4) NOT NULL,
    output_cost_per_m NUMERIC(10, 4) NOT NULL,
    cached_input_cost_per_m NUMERIC(10, 4) NOT NULL,
    active BOOLEAN NOT NULL DEFAULT TRUE,
    effective_from BIGINT NOT NULL
);

-- 6. Tabla evaluation_runs (auditoría de cada intento y veredicto de EvaluationService)
CREATE TABLE IF NOT EXISTS evaluation_runs (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    assignment_id VARCHAR(64) NOT NULL,
    student_id VARCHAR(64) NOT NULL,
    session_id VARCHAR(64),
    policy_version VARCHAR(32) NOT NULL,
    decision VARCHAR(32) NOT NULL,
    reasons TEXT[] NOT NULL DEFAULT '{}',
    confidence INTEGER NOT NULL,
    suggested_score NUMERIC(3, 1),
    proposal JSONB,
    audit_trail JSONB NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_evalruns_assignment FOREIGN KEY (tenant_id, assignment_id) REFERENCES workshop_assignments(tenant_id, id) ON DELETE CASCADE
);

-- 7. Tabla knowledge_chunks (fragmentos RAG con búsqueda Full-Text en español)
CREATE TABLE IF NOT EXISTS knowledge_chunks (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    source_id VARCHAR(64) NOT NULL,
    chunk_index INTEGER NOT NULL,
    title VARCHAR(255) NOT NULL,
    content TEXT NOT NULL,
    token_count INTEGER NOT NULL DEFAULT 0,
    search_vector TSVECTOR GENERATED ALWAYS AS (to_tsvector('spanish', coalesce(title, '') || ' ' || content)) STORED,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_kchunks_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_kchunks_fts ON knowledge_chunks USING GIN(search_vector);
CREATE INDEX IF NOT EXISTS idx_kchunks_source ON knowledge_chunks(tenant_id, source_id);

-- 8. Tabla workshop_drafts (borradores de autoría docente)
CREATE TABLE IF NOT EXISTS workshop_drafts (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    teacher_id VARCHAR(64) NOT NULL,
    subject_id VARCHAR(64) NOT NULL,
    config JSONB NOT NULL DEFAULT '{}',
    version INTEGER NOT NULL DEFAULT 1,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_wdrafts_teacher FOREIGN KEY (tenant_id, teacher_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE,
    CONSTRAINT fk_wdrafts_subject FOREIGN KEY (tenant_id, subject_id) REFERENCES subjects(tenant_id, id) ON DELETE CASCADE
);

-- 9. Tablas de integración, eventos outbox e idempotencia
CREATE TABLE IF NOT EXISTS outbox_events (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    event_type VARCHAR(64) NOT NULL,
    payload JSONB NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING',
    created_at BIGINT NOT NULL,
    processed_at BIGINT,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_outbox_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    key VARCHAR(255) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    response_body JSONB NOT NULL,
    status_code INTEGER NOT NULL,
    created_at BIGINT NOT NULL,
    expires_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, key),
    CONSTRAINT fk_idemp_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS files (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    uploaded_by VARCHAR(64) NOT NULL,
    filename VARCHAR(255) NOT NULL,
    mime_type VARCHAR(128) NOT NULL,
    size_bytes BIGINT NOT NULL,
    storage_key VARCHAR(255) NOT NULL,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_files_user FOREIGN KEY (tenant_id, uploaded_by) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS notifications (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    title VARCHAR(255) NOT NULL,
    body TEXT NOT NULL,
    read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_notif_user FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS consent_records (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL,
    user_id VARCHAR(64) NOT NULL,
    consent_type VARCHAR(64) NOT NULL,
    granted BOOLEAN NOT NULL,
    ip_address VARCHAR(45),
    created_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id),
    CONSTRAINT fk_consent_user FOREIGN KEY (tenant_id, user_id) REFERENCES users(tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS feature_flags (
    tenant_id VARCHAR(64) NOT NULL,
    flag_key VARCHAR(64) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    payload JSONB NOT NULL DEFAULT '{}',
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, flag_key),
    CONSTRAINT fk_flags_tenant FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
);
