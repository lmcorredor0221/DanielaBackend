-- Solo para el laboratorio local, en el alta de una clase nueva. Sin entregas, calificaciones ni resultados.
DO $ux3$
DECLARE
  t CONSTANT text := 'inst_andina';
  a CONSTANT text := 'usr_admin';
  d CONSTANT text := 'usr_D';
  s CONSTANT text := 'sub_math';
  p text;
  stamp bigint := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
  settings jsonb := '{"h1":85,"h2":70,"h3":50,"target":75,"urgent":40,"minimum":3,"freq":2,"window":5,"autonomy":50,
    "early":"tutor","basic":"tutor","priority":"both","verify":"workshop","closure":1,"group":2,"prevalence":20,
    "recoveryMode":"teacher","passBps":6000,"recoveryDays":30}'::jsonb;
  fields jsonb;
BEGIN
  IF inet_server_addr() IS NOT NULL AND NOT (inet_server_addr() <<= inet '127.0.0.0/8' OR inet_server_addr()=inet '::1') THEN
    RAISE EXCEPTION 'Se exige PostgreSQL local';
  END IF;
  PERFORM set_config('app.tenant_id',t,true);
  SELECT period_id INTO STRICT p FROM class_sections WHERE tenant_id=t AND id='ux_section_1' AND subject_id=s AND teacher_id=d;
  IF p IS NULL OR NOT EXISTS (SELECT 1 FROM users WHERE tenant_id=t AND id=a) THEN
    RAISE EXCEPTION 'Falta periodo o administración del laboratorio';
  END IF;
  IF EXISTS (SELECT 1 FROM mastery_policies WHERE tenant_id=t)
    OR EXISTS (SELECT 1 FROM assessment_policy_versions WHERE tenant_id=t)
    OR EXISTS (SELECT 1 FROM cohort_policy_versions WHERE tenant_id=t)
    OR EXISTS (SELECT 1 FROM workshop_assignments WHERE tenant_id=t AND section_id='ux_section_1') THEN
    RAISE EXCEPTION 'La clase no es nueva o ya hay políticas registradas';
  END IF;
  INSERT INTO assessment_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at)
    VALUES (t,'ap_ux3_initial',1,'{"schemaVersion":1,"kind":"QUESTION_HELP_V1","helpFactorsBps":[10000,8000,7000,5000],
      "helpPenaltyBasis":"DELIVERED_COUNT","scaleMax":5,"decimals":2,"rounding":"HALF_UP","allowAutomaticEvaluation":false,
      "allowAutomaticPublication":false,"minConfidence":80,"delegation":{"helpFactors":true,"helpPenaltyBasis":true,
      "minFactorBps":1,"maxFactorBps":9999,"minConfidence":true}}'::jsonb,a,stamp);
  INSERT INTO cohort_policy_versions(tenant_id,id,revision,policy,created_by_id,created_at)
    VALUES (t,'gc_ux3_initial',1,'{"schemaVersion":1,"calibrationEnabled":true,"minCohortSize":5,
      "allowedModes":["POSITIVE_DELTA","TARGET_MEAN"],"allowDecreaseOnRevert":true,
      "studentHistoryVisibility":"OWN_SUMMARY","maxOperationSize":1000}'::jsonb,a,stamp);
  SELECT jsonb_agg(key ORDER BY key) INTO fields FROM jsonb_object_keys(settings) AS key;
  INSERT INTO mastery_policies(tenant_id,period_id,subject_id,section_id,actor_id,settings,delegates,reason,published,base_revision,created_at) VALUES
    (t,'','','',a,settings,jsonb_build_array(jsonb_build_object('kind','teacher','user',d,'period',p,'subject',s,
      'fields',fields,'min','{}'::jsonb,'max','{}'::jsonb)),'Delegación académica para la materia y el periodo del laboratorio.',true,0,stamp),
    (t,p,'','',a,settings,'[]'::jsonb,'Criterios iniciales del periodo con aprobación docente de recuperación.',true,0,stamp);
END
$ux3$;
