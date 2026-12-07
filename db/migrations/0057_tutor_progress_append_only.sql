-- Progress is an immutable evidence ledger. Corrections are represented by a
-- superseding event, never by mutating or deleting prior learning evidence.
GRANT SELECT,INSERT ON subject_tutor_progress_events TO app_rw;
REVOKE UPDATE,DELETE ON subject_tutor_progress_events FROM app_rw;
