ALTER TABLE authoring_operations
  ADD COLUMN IF NOT EXISTS applied_revision INTEGER,
  ADD COLUMN IF NOT EXISTS applied_at BIGINT;

COMMENT ON COLUMN authoring_operations.applied_revision IS
  'Revision del borrador confirmada por la aplicación atómica de esta propuesta.';
