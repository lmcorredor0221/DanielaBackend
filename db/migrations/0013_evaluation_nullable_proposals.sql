-- 0013_evaluation_nullable_proposals.sql
-- Permite que ai_proposed_level y ai_suggested_score sean NULL ante ausencia de propuesta o fallo de IA.

ALTER TABLE final_evaluations
  ALTER COLUMN ai_proposed_level DROP NOT NULL,
  ALTER COLUMN ai_suggested_score DROP NOT NULL;
