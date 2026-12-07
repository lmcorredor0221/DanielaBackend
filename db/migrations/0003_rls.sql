-- Migración 0003_rls.sql: Row Level Security (RLS) y aislamiento de inquilinos
-- Establece el rol app_rw sin bypass RLS y aplica políticas de aislamiento estricto

-- 1. Crear rol de aplicación sin privilegios de bypass ni login si no existe
DO $$
BEGIN
    IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'app_rw') THEN
        CREATE ROLE app_rw NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
    END IF;
END $$;

-- 2. Habilitar RLS forzado y política tenant_isolation en todas las tablas multi-tenant
DO $$
DECLARE
    tbl text;
    tenant_tables text[] := ARRAY[
        'auth_providers',
        'users',
        'audit_events',
        'faculties',
        'academic_periods',
        'subjects',
        'class_sections',
        'enrollments',
        'competencies',
        'concepts',
        'learning_objectives',
        'achievement_criteria',
        'knowledge_sources',
        'workshops',
        'workshop_assignments',
        'learning_sessions',
        'evidence_records',
        'final_evaluations',
        'grades',
        'learning_profiles',
        'competency_mastery_records',
        'tenant_ai_configs',
        'auth_identities',
        'auth_sessions',
        'ai_calls',
        'ai_usage_rollups',
        'evaluation_runs',
        'knowledge_chunks',
        'workshop_drafts',
        'outbox_events',
        'idempotency_keys',
        'files',
        'notifications',
        'consent_records',
        'feature_flags'
    ];
BEGIN
    FOREACH tbl IN ARRAY tenant_tables LOOP
        IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = tbl) THEN
            EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
            EXECUTE format(
                'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true));',
                tbl
            );
        END IF;
    END LOOP;
END $$;

-- 3. Otorgar permisos al rol app_rw en el esquema actual
DO $$
DECLARE
    cur_schema text := current_schema();
BEGIN
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO app_rw;', cur_schema);
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO app_rw;', cur_schema);
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO app_rw;', cur_schema);
    
    -- Inmutabilidad de auditoría: audit_events no permite UPDATE ni DELETE a la aplicación
    IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = cur_schema AND table_name = 'audit_events') THEN
        EXECUTE format('REVOKE UPDATE, DELETE ON %I.audit_events FROM app_rw;', cur_schema);
    END IF;
END $$;
