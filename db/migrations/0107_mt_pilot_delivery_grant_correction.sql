-- R52 / PA10b: restore the narrow PA10a read projection used by verified
-- membership policy evaluation. Do not grant table DML or delivery access.
DO $$
DECLARE
  app_schema text := current_schema();
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  IF to_regnamespace(app_schema) IS NULL OR to_regnamespace(auth_schema) IS NULL THEN
    RAISE EXCEPTION 'PA10b R52 requires app and auth-access schemas';
  END IF;
  EXECUTE format('REVOKE INSERT,UPDATE,DELETE ON %I.email_flows FROM platform_provisioner',auth_schema);
  EXECUTE format('REVOKE ALL ON %I.email_deliveries FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor,auth_mail_executor_login',auth_schema);
  EXECUTE format('GRANT SELECT (flow_id,context_id,normalized_email,channel,state,browser_nonce_hash,proof_ticket_hash,proof_key_id,proof_expires_at,expires_at,verified_at,tenant_hint) ON %I.email_flows TO platform_provisioner',auth_schema);
  EXECUTE format('COMMENT ON TABLE %I.email_flows IS %L',auth_schema,'PA10a/PA10b: platform_provisioner retains only the PA10a column projection required by the SECURITY DEFINER policy reader; no delivery-table access.');
END $$;
