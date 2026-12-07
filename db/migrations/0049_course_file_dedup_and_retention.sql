-- Course repository uploads are shared resources, not personal attachments.
-- Retain them if their original uploader is removed and deduplicate within a course.
ALTER TABLE files
  ALTER COLUMN uploaded_by DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS course_subject_id VARCHAR(64);

ALTER TABLE files
  DROP CONSTRAINT IF EXISTS fk_files_user,
  ADD CONSTRAINT fk_files_user FOREIGN KEY (tenant_id,uploaded_by)
    REFERENCES users(tenant_id,id) ON DELETE SET NULL (uploaded_by),
  ADD CONSTRAINT fk_files_course_subject FOREIGN KEY (tenant_id,course_subject_id)
    REFERENCES subjects(tenant_id,id) ON DELETE SET NULL (course_subject_id);

CREATE INDEX IF NOT EXISTS idx_files_course_hash
  ON files(tenant_id,course_subject_id,sha256) WHERE course_subject_id IS NOT NULL AND sha256 IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_files_course_content_hash
  ON files(tenant_id,course_subject_id,sha256) WHERE course_subject_id IS NOT NULL AND sha256 IS NOT NULL;
