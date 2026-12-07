-- 0010_profile_competencies.sql
-- Alineación de competency_mastery_records y competencies para soportar historial, códigos y conteos de evidencia de PgProfileRepository

ALTER TABLE competencies
  ADD COLUMN IF NOT EXISTS code VARCHAR(64);

ALTER TABLE competency_mastery_records
  ADD COLUMN IF NOT EXISTS current_level INT,
  ADD COLUMN IF NOT EXISTS independent_evidence_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS assisted_evidence_count INT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_assessed_at BIGINT,
  ADD COLUMN IF NOT EXISTS history JSONB NOT NULL DEFAULT '[]';

-- evaluation_id puede ser nulo cuando se acumula el progreso de la competencia en el perfil
ALTER TABLE competency_mastery_records ALTER COLUMN evaluation_id DROP NOT NULL;
ALTER TABLE competency_mastery_records ALTER COLUMN score DROP NOT NULL;
ALTER TABLE competency_mastery_records ALTER COLUMN confirmed_at DROP NOT NULL;
ALTER TABLE competency_mastery_records ALTER COLUMN level DROP NOT NULL;
ALTER TABLE competency_mastery_records ALTER COLUMN independence_mode DROP NOT NULL;
