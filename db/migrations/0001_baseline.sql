-- Schema PostgreSQL para Plataforma Pedagógica Adaptativa Multi-Tenant
-- Slice 1: Fundaciones, Slice 2: Académica, Slice 3: Pedagógica, Slice 5: Runtime & Slice 6: Evaluación y Rúbricas

-- 1. Fundaciones Multi-Tenant
CREATE TABLE IF NOT EXISTS tenants (
    id VARCHAR(64) PRIMARY KEY,
    slug VARCHAR(64) UNIQUE NOT NULL,
    name VARCHAR(255) NOT NULL,
    domain VARCHAR(255) NOT NULL,
    data_protection_mode VARCHAR(32) NOT NULL DEFAULT 'MINORS_STRICT_LEY1581',
    zero_data_retention BOOLEAN NOT NULL DEFAULT TRUE,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    branding JSONB NOT NULL DEFAULT '{}',
    regional JSONB NOT NULL DEFAULT '{}',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tenants_domain ON tenants(domain);
CREATE INDEX IF NOT EXISTS idx_tenants_slug ON tenants(slug);

CREATE TABLE IF NOT EXISTS auth_providers (
    id VARCHAR(64) NOT NULL,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(128) NOT NULL,
    type VARCHAR(32) NOT NULL,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    connected BOOLEAN NOT NULL DEFAULT FALSE,
    client_id VARCHAR(255) NOT NULL DEFAULT '',
    client_secret_encrypted TEXT,
    issuer_url TEXT NOT NULL DEFAULT '',
    domain_restriction VARCHAR(255),
    default_role VARCHAR(32) NOT NULL DEFAULT 'estudiante',
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, id)
);

CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    email VARCHAR(255) NOT NULL,
    name VARCHAR(255) NOT NULL,
    role VARCHAR(32) NOT NULL,
    provider VARCHAR(64) NOT NULL DEFAULT 'local',
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    created_at BIGINT NOT NULL,
    CONSTRAINT uq_user_tenant_email UNIQUE (tenant_id, email)
);

CREATE INDEX IF NOT EXISTS idx_users_tenant_role ON users(tenant_id, role);

CREATE TABLE IF NOT EXISTS audit_events (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    actor_id VARCHAR(64) NOT NULL,
    actor_role VARCHAR(32) NOT NULL,
    action VARCHAR(128) NOT NULL,
    entity VARCHAR(128) NOT NULL,
    entity_id VARCHAR(64) NOT NULL,
    correlation_id VARCHAR(64) NOT NULL,
    timestamp BIGINT NOT NULL,
    metadata JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_audit_tenant_time ON audit_events(tenant_id, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_audit_correlation ON audit_events(correlation_id);

-- 2. Gestión Académica (Slice 2)
CREATE TABLE IF NOT EXISTS faculties (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    code VARCHAR(32) NOT NULL,
    name VARCHAR(255) NOT NULL,
    CONSTRAINT uq_faculty_tenant_code UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS academic_periods (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name VARCHAR(64) NOT NULL,
    current BOOLEAN NOT NULL DEFAULT FALSE,
    start_date BIGINT NOT NULL,
    end_date BIGINT NOT NULL,
    CONSTRAINT uq_period_tenant_name UNIQUE (tenant_id, name)
);

CREATE TABLE IF NOT EXISTS subjects (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    faculty_id VARCHAR(64) NOT NULL REFERENCES faculties(id) ON DELETE RESTRICT,
    code VARCHAR(32) NOT NULL,
    name VARCHAR(255) NOT NULL,
    credits INT NOT NULL DEFAULT 3,
    CONSTRAINT uq_subject_tenant_code UNIQUE (tenant_id, code)
);

CREATE TABLE IF NOT EXISTS class_sections (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
    group_name VARCHAR(32) NOT NULL,
    period_id VARCHAR(64) NOT NULL REFERENCES academic_periods(id) ON DELETE RESTRICT,
    schedule JSONB NOT NULL,
    teacher_id VARCHAR(64) REFERENCES users(id) ON DELETE SET NULL, -- Exactamente un docente responsable
    capacity INT NOT NULL DEFAULT 35,
    enrolled_count INT NOT NULL DEFAULT 0,
    CONSTRAINT uq_section_unique_group UNIQUE (tenant_id, subject_id, period_id, group_name)
);

CREATE INDEX IF NOT EXISTS idx_sections_teacher ON class_sections(tenant_id, teacher_id);

CREATE TABLE IF NOT EXISTS enrollments (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
    section_id VARCHAR(64) REFERENCES class_sections(id) ON DELETE SET NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    previous_section_id VARCHAR(64),
    enrolled_at BIGINT NOT NULL,
    CONSTRAINT uq_enrollment_student_subject UNIQUE (tenant_id, student_id, subject_id)
);

CREATE INDEX IF NOT EXISTS idx_enrollments_section ON enrollments(tenant_id, section_id);

-- 3. Modelo Pedagógico (Slice 3)
CREATE TABLE IF NOT EXISTS competencies (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT,
    CONSTRAINT uq_competency_tenant_name UNIQUE (tenant_id, subject_id, name)
);

CREATE TABLE IF NOT EXISTS concepts (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL REFERENCES competencies(id) ON DELETE CASCADE,
    name VARCHAR(255) NOT NULL,
    description TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS learning_objectives (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL REFERENCES competencies(id) ON DELETE CASCADE,
    text TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS achievement_criteria (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL REFERENCES competencies(id) ON DELETE CASCADE,
    text TEXT NOT NULL,
    min_independent_achievements INT NOT NULL DEFAULT 2
);

CREATE TABLE IF NOT EXISTS knowledge_sources (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    type VARCHAR(32) NOT NULL,
    reference TEXT NOT NULL,
    verified BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS workshops (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE RESTRICT,
    title VARCHAR(255) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
    published_version_number INT,
    config JSONB NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_workshops_subject ON workshops(tenant_id, subject_id);

CREATE TABLE IF NOT EXISTS workshop_versions (
    id VARCHAR(64) PRIMARY KEY,
    workshop_id VARCHAR(64) NOT NULL REFERENCES workshops(id) ON DELETE CASCADE,
    version_number INT NOT NULL,
    created_at BIGINT NOT NULL,
    created_by_id VARCHAR(64) NOT NULL REFERENCES users(id),
    change_note TEXT NOT NULL,
    config JSONB NOT NULL,
    tutor_prompt_spec TEXT NOT NULL,
    evaluator_prompt_spec TEXT NOT NULL,
    CONSTRAINT uq_workshop_version UNIQUE (workshop_id, version_number)
);

CREATE TABLE IF NOT EXISTS workshop_assignments (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    workshop_id VARCHAR(64) NOT NULL REFERENCES workshops(id) ON DELETE RESTRICT,
    section_id VARCHAR(64) NOT NULL REFERENCES class_sections(id) ON DELETE CASCADE,
    published_version_number INT NOT NULL, -- Versión inmutable
    weight INT NOT NULL DEFAULT 0,
    is_graded BOOLEAN NOT NULL DEFAULT TRUE,
    eval_mode VARCHAR(32) NOT NULL DEFAULT 'Híbrida',
    min_confidence INT NOT NULL DEFAULT 75,
    due_date BIGINT NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'DRAFT',
    CONSTRAINT uq_assignment_unique_section UNIQUE (tenant_id, workshop_id, section_id)
);

CREATE INDEX IF NOT EXISTS idx_assignments_section ON workshop_assignments(tenant_id, section_id);

-- 4. Runtime de Sesiones (Slice 5)
CREATE TABLE IF NOT EXISTS learning_sessions (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assignment_id VARCHAR(64) NOT NULL REFERENCES workshop_assignments(id) ON DELETE RESTRICT,
    workshop_version_number INT NOT NULL, -- Inmutable
    current_phase_index INT NOT NULL DEFAULT 0,
    current_item_index INT NOT NULL DEFAULT 0,
    attempts_count INT NOT NULL DEFAULT 0,
    hints_count INT NOT NULL DEFAULT 0,
    total_attempts INT NOT NULL DEFAULT 0,
    total_hints INT NOT NULL DEFAULT 0,
    status VARCHAR(32) NOT NULL DEFAULT 'ACTIVE',
    started_at BIGINT NOT NULL,
    last_activity_at BIGINT NOT NULL,
    log JSONB NOT NULL DEFAULT '[]'
);

CREATE INDEX IF NOT EXISTS idx_sessions_student_asg ON learning_sessions(tenant_id, student_id, assignment_id);

-- 5. Evaluación y Rúbricas (Slice 6)
CREATE TABLE IF NOT EXISTS evidence_records (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    session_id VARCHAR(64) NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    assignment_id VARCHAR(64) NOT NULL REFERENCES workshop_assignments(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL REFERENCES competencies(id) ON DELETE RESTRICT,
    activity_phase VARCHAR(128) NOT NULL,
    student_response TEXT NOT NULL,
    observed_error TEXT,
    help_received VARCHAR(128) NOT NULL,
    tutor_intervention TEXT NOT NULL,
    outcome_after_intervention TEXT NOT NULL,
    attempts_count INT NOT NULL DEFAULT 1,
    is_independent BOOLEAN NOT NULL DEFAULT TRUE,
    created_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_evidence_student ON evidence_records(tenant_id, student_id);

CREATE TABLE IF NOT EXISTS final_evaluations (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    assignment_id VARCHAR(64) NOT NULL REFERENCES workshop_assignments(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    session_id VARCHAR(64) NOT NULL REFERENCES learning_sessions(id) ON DELETE CASCADE,
    eval_mode VARCHAR(32) NOT NULL DEFAULT 'Híbrida',
    status VARCHAR(32) NOT NULL DEFAULT 'PENDING_REVIEW',
    ai_proposed_level INT NOT NULL,
    ai_confidence INT NOT NULL,
    ai_suggested_score NUMERIC(3, 1) NOT NULL, -- Escala 0.0 - 5.0
    ai_rationale TEXT NOT NULL,
    confirmed_level INT,
    final_score NUMERIC(3, 1),
    teacher_note TEXT,
    reviewed_by_id VARCHAR(64) REFERENCES users(id),
    reviewed_at BIGINT,
    created_at BIGINT NOT NULL,
    CONSTRAINT uq_evaluation_session UNIQUE (tenant_id, session_id)
);

CREATE TABLE IF NOT EXISTS grades (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    assignment_id VARCHAR(64) NOT NULL REFERENCES workshop_assignments(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    section_id VARCHAR(64) NOT NULL REFERENCES class_sections(id) ON DELETE CASCADE,
    score NUMERIC(3, 1) NOT NULL, -- 0.0 a 5.0
    scale VARCHAR(32) NOT NULL DEFAULT '0.0 - 5.0',
    is_published BOOLEAN NOT NULL DEFAULT FALSE,
    published_at BIGINT NOT NULL,
    CONSTRAINT uq_grade_student_assignment UNIQUE (tenant_id, student_id, assignment_id)
);

-- ==========================================
-- SLICE 7: PERFIL DE APRENDIZAJE Y EVIDENCIAS
-- ==========================================

CREATE TABLE IF NOT EXISTS learning_profiles (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    student_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    subject_id VARCHAR(64) NOT NULL REFERENCES subjects(id) ON DELETE CASCADE,
    section_id VARCHAR(64) NOT NULL REFERENCES class_sections(id) ON DELETE CASCADE,
    overall_mastery_percentage INT NOT NULL DEFAULT 0,
    updated_at BIGINT NOT NULL,
    CONSTRAINT uq_learning_profile UNIQUE (tenant_id, student_id, section_id)
);

CREATE TABLE IF NOT EXISTS competency_mastery_records (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    profile_id VARCHAR(64) NOT NULL REFERENCES learning_profiles(id) ON DELETE CASCADE,
    competency_id VARCHAR(64) NOT NULL REFERENCES competencies(id) ON DELETE CASCADE,
    evaluation_id VARCHAR(64) NOT NULL REFERENCES final_evaluations(id) ON DELETE CASCADE,
    level INT NOT NULL, -- 0..3
    independence_mode VARCHAR(32) NOT NULL DEFAULT 'INDEPENDENT',
    score NUMERIC(3, 1) NOT NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'AI_PROPOSAL_PENDING', -- CONFIRMED_TEACHER, AI_PROPOSAL_PENDING, INSUFFICIENT_EVIDENCE
    confirmed_by_id VARCHAR(64) REFERENCES users(id),
    confirmed_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mastery_profile ON competency_mastery_records(tenant_id, profile_id, competency_id);

-- ==========================================
-- GOBERNANZA DE IA Y PROVEEDORES DE LLM
-- ==========================================

CREATE TABLE IF NOT EXISTS tenant_ai_configs (
    id VARCHAR(64) PRIMARY KEY,
    tenant_id VARCHAR(64) NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    active_provider VARCHAR(32) NOT NULL DEFAULT 'deepseek', -- 'deepseek', 'openai', 'gemini', 'mock'
    deepseek_api_key TEXT,
    deepseek_model VARCHAR(64) NOT NULL DEFAULT 'deepseek-chat',
    openai_api_key TEXT,
    openai_model VARCHAR(64) NOT NULL DEFAULT 'gpt-4o-mini',
    gemini_api_key TEXT,
    gemini_model VARCHAR(64) NOT NULL DEFAULT 'gemini-1.5-flash',
    temperature NUMERIC(3, 2) NOT NULL DEFAULT 0.30,
    max_output_tokens INT NOT NULL DEFAULT 400,
    force_prompt_cache BOOLEAN NOT NULL DEFAULT TRUE,
    monthly_token_limit BIGINT NOT NULL DEFAULT 5000000,
    alert_threshold_pct INT NOT NULL DEFAULT 80,
    updated_at BIGINT NOT NULL,
    updated_by VARCHAR(64) REFERENCES users(id),
    CONSTRAINT uq_tenant_ai_config UNIQUE (tenant_id)
);


