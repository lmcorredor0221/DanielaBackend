-- PA10a: keep the verified user row locked until caller commits session creation.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  IF to_regnamespace(app_schema) IS NULL OR to_regnamespace(control_schema) IS NULL OR to_regnamespace(auth_schema) IS NULL THEN
    RAISE EXCEPTION 'PA10a user-lock migration requires app, control, and auth-access schemas';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability') THEN
    RAISE EXCEPTION 'PA10a user-lock migration requires auth_access_capability';
  END IF;
  EXECUTE format('GRANT UPDATE (status) ON %I.users TO auth_access_capability',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS auth_access_verified_flow_user_lock ON %I.users',app_schema);
  EXECUTE format($policy$
    CREATE POLICY auth_access_verified_flow_user_lock ON %1$I.users FOR UPDATE TO auth_access_capability
    USING (tenant_id=current_setting('app.tenant_id',true) AND id=nullif(current_setting('app.auth_email_lock_user_id',true),''))
    WITH CHECK (tenant_id=current_setting('app.tenant_id',true) AND id=nullif(current_setting('app.auth_email_lock_user_id',true),''))
  $policy$,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.claim_verified_membership(
      p_flow_id text,p_context_id text,p_proof_ticket_hash text,p_nonce_hash text,p_tenant_id text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; user_row record; policy_result jsonb; candidate_user_id text; user_found boolean;
    BEGIN
      IF p_now IS NULL OR p_flow_id IS NULL OR p_tenant_id IS NULL OR
         p_proof_ticket_hash !~ '^[a-f0-9]{64}$' OR p_nonce_hash !~ '^[a-f0-9]{64}$' THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.proof_ticket_hash<>p_proof_ticket_hash OR f.browser_nonce_hash<>p_nonce_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      PERFORM set_config('app.auth_email_flow_id',p_flow_id,true);
      policy_result:=%2$I.read_pilot_policy_for_verified_flow(p_flow_id,p_context_id,p_proof_ticket_hash,p_nonce_hash,p_tenant_id,p_now,TRUE);
      IF policy_result->>'status'<>'ELIGIBLE' THEN RETURN jsonb_build_object('status','MEMBERSHIP_NOT_ELIGIBLE'); END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND OR f.context_id<>p_context_id OR f.state<>'VERIFIED' OR f.normalized_email IS NULL OR
         f.proof_ticket_hash<>p_proof_ticket_hash OR f.browser_nonce_hash<>p_nonce_hash OR
         f.proof_expires_at<=p_now OR f.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','NOT_VERIFIED');
      END IF;
      candidate_user_id:=policy_result->>'userId';
      IF candidate_user_id IS NULL THEN RETURN jsonb_build_object('status','MEMBERSHIP_NOT_ELIGIBLE'); END IF;
      PERFORM set_config('app.auth_email_lock_user_id',candidate_user_id,true);
      SELECT id,tenant_id,role,status INTO user_row FROM %3$I.users
        WHERE tenant_id=p_tenant_id AND id=candidate_user_id AND lower(btrim(email))=f.normalized_email
          AND status='ACTIVE' AND lower(role) IN ('docente','estudiante') FOR SHARE;
      user_found:=FOUND;
      PERFORM set_config('app.auth_email_lock_user_id','',true);
      IF NOT coalesce(user_found,FALSE) THEN RETURN jsonb_build_object('status','MEMBERSHIP_NOT_ELIGIBLE'); END IF;
      UPDATE %1$I.email_flows SET state='CONSUMED',normalized_email=NULL,tenant_hint=NULL,challenge_mac=NULL,
        challenge_key_id=NULL,proof_ticket_hash=NULL,proof_key_id=NULL,proof_expires_at=NULL,consumed_at=p_now,updated_at=p_now
        WHERE flow_id=p_flow_id;
      RETURN jsonb_build_object('status','CLAIMED','tenantId',user_row.tenant_id,'userId',user_row.id,'role',user_row.role,
        'proofChannel',f.channel,'pocPolicyVersion',policy_result->'pocPolicyVersion');
    END
    $body$
  $fn$,auth_schema,control_schema,app_schema);
  EXECUTE format('ALTER FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) OWNER TO auth_access_capability',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) FROM PUBLIC,platform_rw,platform_provisioner',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.claim_verified_membership(text,text,text,text,text,bigint) TO app_rw',auth_schema);
END $$;
