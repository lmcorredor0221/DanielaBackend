-- PA10a corrective migration: preserve applied 0103 and repair verified pilot discovery.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF to_regnamespace(app_schema) IS NULL OR to_regnamespace(control_schema) IS NULL OR to_regnamespace(auth_schema) IS NULL THEN
    RAISE EXCEPTION 'PA10a correction requires app, platform-control, and auth-access schemas';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability') THEN
    RAISE EXCEPTION 'PA10a correction requires restricted capability roles';
  END IF;

  EXECUTE format('DROP POLICY IF EXISTS auth_access_verified_flow_tenant_lock ON %I.tenants',app_schema);
  EXECUTE format($policy$
    CREATE POLICY auth_access_verified_flow_tenant_lock ON %1$I.tenants FOR UPDATE TO platform_provisioner
    USING (id=nullif(current_setting('app.auth_email_lock_tenant_id',true),''))
    WITH CHECK (id=nullif(current_setting('app.auth_email_lock_tenant_id',true),''))
  $policy$,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.read_pilot_policy_for_verified_flow(
      p_flow_id text,p_context_id text,p_proof_ticket_hash text,p_nonce_hash text,p_tenant_id text,p_now bigint,p_lock_tenant boolean DEFAULT false
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I,%2$I,%3$I AS $body$
    DECLARE f record; tenant_row record; policy_row record; user_row record; user_count integer; tenant_found boolean;
      now_at timestamptz;
    BEGIN
      IF p_flow_id IS NULL OR p_context_id IS NULL OR p_tenant_id IS NULL OR p_now IS NULL OR
         p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      PERFORM set_config('app.auth_email_flow_id',p_flow_id,true);
      SELECT flow_id,context_id,normalized_email,channel,state,browser_nonce_hash,proof_ticket_hash,proof_expires_at,expires_at,tenant_hint
        INTO f FROM %3$I.email_flows WHERE flow_id=p_flow_id;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.browser_nonce_hash<>p_nonce_hash OR f.proof_ticket_hash<>p_proof_ticket_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      IF p_lock_tenant THEN
        PERFORM set_config('app.auth_email_lock_tenant_id',p_tenant_id,true);
        SELECT id,slug,name,status INTO tenant_row FROM %2$I.tenants WHERE id=p_tenant_id FOR NO KEY UPDATE;
        tenant_found:=FOUND;
        PERFORM set_config('app.auth_email_lock_tenant_id','',true);
      ELSE
        SELECT id,slug,name,status INTO tenant_row FROM %2$I.tenants WHERE id=p_tenant_id;
        tenant_found:=FOUND;
      END IF;
      IF NOT coalesce(tenant_found,FALSE) OR tenant_row.status IS DISTINCT FROM 'ACTIVE' THEN
        RETURN jsonb_build_object('status','NOT_ELIGIBLE');
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT tenant_id,version,poc_access,poc_access_version INTO policy_row
        FROM %1$I.tenant_auth_policies WHERE tenant_id=p_tenant_id FOR SHARE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_ELIGIBLE'); END IF;
      SELECT count(*)::integer INTO user_count FROM %2$I.users
        WHERE tenant_id=p_tenant_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante');
      IF user_count<>1 THEN RETURN jsonb_build_object('status','NOT_ELIGIBLE'); END IF;
      SELECT id,role,status INTO user_row FROM %2$I.users
        WHERE tenant_id=p_tenant_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante');
      now_at:=to_timestamp(p_now/1000.0);
      IF coalesce((policy_row.poc_access->>'enabled')::boolean,FALSE) IS NOT TRUE OR
         nullif(policy_row.poc_access->>'startsAt','') IS NULL OR nullif(policy_row.poc_access->>'endsAt','') IS NULL OR
         (policy_row.poc_access->>'startsAt')::timestamptz>now_at OR (policy_row.poc_access->>'endsAt')::timestamptz<=now_at OR
         NOT (policy_row.poc_access->'channels' ? f.channel) THEN
        RETURN jsonb_build_object('status','NOT_ELIGIBLE');
      END IF;
      RETURN jsonb_build_object('status','ELIGIBLE','tenantId',tenant_row.id,'tenantSlug',tenant_row.slug,
        'tenantName',tenant_row.name,'userId',user_row.id,'role',user_row.role,'proofChannel',f.channel,
        'policyVersion',policy_row.version,'pocPolicyVersion',policy_row.poc_access_version);
    END
    $body$
  $fn$,control_schema,app_schema,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) OWNER TO platform_provisioner',control_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) FROM PUBLIC,app_rw,platform_rw,platform_provisioner',control_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.read_pilot_policy_for_verified_flow(text,text,text,text,text,bigint,boolean) TO auth_access_capability',control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.create_email_flow(
      p_flow_id text,p_context_id text,p_email text,p_channel text,p_challenge_mac text,p_challenge_key_id text,
      p_nonce_hash text,p_tenant_hint text,p_now bigint,p_expires_at bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    BEGIN
      IF p_flow_id IS NULL OR p_flow_id !~ '^[A-Za-z0-9_-]{12,64}$' OR p_context_id IS NULL OR p_context_id !~ '^[A-Za-z0-9_-]{12,64}$' OR
         p_email IS NULL OR length(p_email)>320 OR p_email<>lower(btrim(p_email)) OR p_email !~ '^[^[:space:]@]+@[^[:space:]@]+[.][^[:space:]@]+$' OR
         p_channel NOT IN ('EMAIL_OTP','EMAIL_LINK') OR p_challenge_mac !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' OR
         p_challenge_key_id IS NULL OR length(p_challenge_key_id) NOT BETWEEN 1 AND 64 OR p_now IS NULL OR p_expires_at IS NULL OR
         p_expires_at<=p_now OR p_expires_at>p_now+600000 OR (p_tenant_hint IS NOT NULL AND length(p_tenant_hint)>64) THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      INSERT INTO %1$I.email_flows(flow_id,context_id,normalized_email,channel,state,challenge_mac,challenge_key_id,browser_nonce_hash,
        tenant_hint,attempt_count,created_at,updated_at,expires_at,pii_purge_after)
      VALUES(p_flow_id,p_context_id,p_email,p_channel,'PENDING',p_challenge_mac,p_challenge_key_id,p_nonce_hash,p_tenant_hint,0,p_now,p_now,p_expires_at,p_expires_at+86400000);
      RETURN jsonb_build_object('status','CREATED','flowId',p_flow_id,'contextId',p_context_id,'expiresAt',p_expires_at);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.create_email_flow(text,text,text,text,text,text,text,text,bigint,bigint) TO app_rw',auth_schema);
END $$;

