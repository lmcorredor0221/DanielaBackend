-- Configurable defaults for new academic sections. Existing section capacities are untouched.
ALTER TABLE subjects ADD COLUMN IF NOT EXISTS default_section_capacity INT;
ALTER TABLE subjects ADD CONSTRAINT subjects_default_section_capacity_range
  CHECK (default_section_capacity IS NULL OR default_section_capacity BETWEEN 1 AND 1000);

CREATE TABLE IF NOT EXISTS academic_tenant_settings (
  tenant_id VARCHAR(64) PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
  default_section_capacity INT NOT NULL DEFAULT 30 CHECK (default_section_capacity BETWEEN 1 AND 1000),
  updated_at BIGINT NOT NULL DEFAULT 0
);
