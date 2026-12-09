-- GC06: distinguish the visible grade change from the calibration-ledger movement.
-- Additive and safe for existing APPLY records: their ledger movement equals the
-- score delta recorded by GC02.
ALTER TABLE cohort_calibration_items
  ADD COLUMN calibration_delta NUMERIC(8,4);

UPDATE cohort_calibration_items
SET calibration_delta = applied_delta
WHERE calibration_delta IS NULL;

ALTER TABLE cohort_calibration_items
  ALTER COLUMN calibration_delta SET NOT NULL,
  ADD CONSTRAINT ck_cohort_calibration_item_ledger_delta CHECK (
    (calibration_kind = 'APPLY' AND calibration_delta = applied_delta AND calibration_delta >= 0)
    OR (calibration_kind = 'REVERT' AND calibration_delta <= 0)
  );
