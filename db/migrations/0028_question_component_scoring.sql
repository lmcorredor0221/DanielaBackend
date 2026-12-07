-- Versioned component score projections. Existing results and published grades are preserved verbatim.
ALTER TABLE workshop_item_results DROP CONSTRAINT workshop_item_results_status_check;
ALTER TABLE workshop_item_results ADD CONSTRAINT workshop_item_results_status_check CHECK
  (status IN ('AWAITING_INITIAL_RESPONSE','HELP_REQUESTED','AWAITING_ASSISTED_RESPONSE','AWAITING_REVISION',
    'CORRECT','INCORRECT_EXHAUSTED','REVIEW_REQUIRED','CLOSED_ASSESSED'));
ALTER TABLE workshop_item_results ALTER COLUMN points TYPE NUMERIC(32,16)
  USING points::NUMERIC(32,16);
ALTER TABLE workshop_item_results ADD CONSTRAINT workshop_closed_assessed_has_points
  CHECK(status<>'CLOSED_ASSESSED' OR points IS NOT NULL);
