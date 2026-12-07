-- 0012_analytics.sql
-- Vistas materializadas / tablas agregadas para métricas por sección, competencia y tenant con k-anonimato (T092)

-- 1. Tabla o vista materializada para analíticas por sección y competencia
-- Nota: Para compatibilidad en tests locales con SQLite/mock o entornos PostgreSQL, definimos las vistas/tablas requeridas.
CREATE TABLE IF NOT EXISTS analytics_section_competencies (
    tenant_id VARCHAR(64) NOT NULL,
    section_id VARCHAR(64) NOT NULL,
    competency_id VARCHAR(64) NOT NULL,
    competency_code VARCHAR(64),
    competency_name VARCHAR(255),
    enrolled_count INT NOT NULL DEFAULT 0,
    evaluated_count INT NOT NULL DEFAULT 0,
    average_mastery_percentage NUMERIC(5, 2) NOT NULL DEFAULT 0,
    traffic_light VARCHAR(16) NOT NULL DEFAULT 'RED', -- 'GREEN' | 'YELLOW' | 'RED'
    is_suppressed BOOLEAN NOT NULL DEFAULT FALSE,
    updated_at BIGINT NOT NULL,
    PRIMARY KEY (tenant_id, section_id, competency_id)
);

CREATE INDEX IF NOT EXISTS idx_analytics_section ON analytics_section_competencies(tenant_id, section_id);

-- 2. Tabla de umbrales configurables por tenant para el semáforo
CREATE TABLE IF NOT EXISTS tenant_analytics_thresholds (
    tenant_id VARCHAR(64) PRIMARY KEY,
    min_k_anonymity INT NOT NULL DEFAULT 5,
    green_min_percentage NUMERIC(5, 2) NOT NULL DEFAULT 70.0,
    yellow_min_percentage NUMERIC(5, 2) NOT NULL DEFAULT 50.0,
    updated_at BIGINT NOT NULL
);

-- 3. Habilitar RLS y permisos para app_rw
DO $$
DECLARE
    tbl text;
    cur_schema text := current_schema();
BEGIN
    FOREACH tbl IN ARRAY ARRAY['analytics_section_competencies', 'tenant_analytics_thresholds'] LOOP
        IF EXISTS (SELECT FROM information_schema.tables WHERE table_schema = cur_schema AND table_name = tbl) THEN
            EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY;', tbl);
            EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I;', tbl);
            EXECUTE format(
                'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true));',
                tbl
            );
            EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I TO app_rw;', tbl);
        END IF;
    END LOOP;
END $$;
