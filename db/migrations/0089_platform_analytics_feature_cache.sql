-- AP-11-06a: normalize structured attribution inputs once per ledger row.
-- The category order and feature labels intentionally match migration 0086.
DO $$
DECLARE
  control_schema text := CASE WHEN current_schema()='public' THEN 'platform_control' ELSE current_schema() || '_platform_control' END;
BEGIN
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_analytics_feature(p_workflow text,p_task text,p_stage text)
    RETURNS text
    LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE
    SET search_path=pg_catalog
    AS $body$
    DECLARE
      w text := upper(regexp_replace(btrim(coalesce(p_workflow,'')),'[-[:space:]]+','_','g'));
      t text := upper(btrim(coalesce(p_task,'')));
      s text := upper(btrim(coalesce(p_stage,'')));
    BEGIN
      RETURN CASE
        WHEN w IN ('TUTOR_TURN','WORKSHOP_SUPPORT','SUBJECT_TUTOR')
          AND t IN ('NORMALIZE_MATH_NOTATION','NORMALIZE_EVIDENCE','SEMANTIC_EVALUATION')
          AND s IN ('MATH_NOTATION_NORMALIZATION','SEMANTIC_EVALUATION','ANSWER_EVALUATION','ANSWER_VERIFICATION') THEN 'EVALUATION'
        WHEN w IN ('AUTHORING_DOCUMENT','ACADEMIC_CURRICULUM_IMPORT','DOCUMENT_INGESTION') THEN 'DOCUMENTS'
        WHEN w IN ('AUTHORING_GUIDANCE','AUTHORING_INSTRUCTION') THEN 'AUTHORING_HELP'
        WHEN w IN ('AUTHORING_PREVIEW','TUTOR_PREVIEW','TEACHER_PREVIEW') THEN 'TEACHER_TESTS'
        WHEN w IN ('REMEDIATION_TUTOR','REMEDIATION') THEN 'REMEDIATION'
        WHEN w IN ('WORKSHOP_EVALUATION','COMPONENT_REASSESSMENT','ANSWER_EVALUATION') THEN 'EVALUATION'
        WHEN w IN ('SUBJECT_TUTOR','WORKSHOP_SUPPORT','TUTOR_TURN','TUTORING') THEN 'TUTORING'
        WHEN w IN ('PLATFORM_AI_CONNECTION_PROBE','PLATFORM_OPERATION','PLATFORM_OPERATIONS') THEN 'PLATFORM_OPERATIONS'
        WHEN w='OTHER' THEN 'OTHER'
        WHEN w IN ('AUTHORING_GENERATION','AUTHORING_REVIEW','AUTHORING') THEN 'AUTHORING'
        WHEN t IN ('COURSE_CURRICULUM_CATALOG_EXTRACTION','CURRICULUM_EXTRACTION','DOCUMENT_EXTRACTION','DOCUMENT_EMBEDDING') THEN 'DOCUMENTS'
        WHEN t IN ('CONTEXTUAL_GUIDANCE','INSTRUCTION_COMPOSITION') THEN 'AUTHORING_HELP'
        WHEN t IN ('AUTHORING_ITEM_ASSESSMENT','ITEM_ASSESSMENT','PEDAGOGICAL_WELCOME','PEDAGOGICAL_DESIGN_REVIEW') OR left(t,10)='AUTHORING_' THEN 'AUTHORING'
        WHEN t IN ('PLATFORM_AI_CONNECTION_PROBE','PLATFORM_OPERATION') THEN 'PLATFORM_OPERATIONS'
        WHEN t IN ('SOCRATIC_GUIDANCE','SOCRATIC_HINT','HINT_QUALITY_REVIEW') THEN 'TUTORING'
        WHEN t IN ('NORMALIZE_MATH_NOTATION','NORMALIZE_EVIDENCE','SEMANTIC_EVALUATION')
          AND s IN ('MATH_NOTATION_NORMALIZATION','SEMANTIC_EVALUATION','ANSWER_EVALUATION','ANSWER_VERIFICATION') THEN 'EVALUATION'
        ELSE 'UNCLASSIFIED'
      END;
    END
    $body$
  $fn$, control_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_analytics_feature(text,text,text) OWNER TO platform_analytics_owner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_analytics_feature(text,text,text) FROM PUBLIC,platform_rw',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_analytics_feature(text,text,text) TO platform_analytics_owner',control_schema);
END $$;
