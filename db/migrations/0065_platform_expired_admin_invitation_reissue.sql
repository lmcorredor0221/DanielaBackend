-- AP-03: permitir recuperar una invitación INITIAL_ADMIN ya vencida.
DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_issue_initial_admin_link(
      p_actor_id text,p_tenant_id text,p_invitation_id text,p_token_hash text,p_expires_at bigint,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE tenant_status text; prior_invite record; next_version integer; admin_login text; prior_status text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %2$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT status INTO tenant_status FROM %1$I.tenants WHERE id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF tenant_status <> 'PROVISIONING' THEN RETURN jsonb_build_object('status','TENANT_NOT_PROVISIONING'); END IF;
      SELECT * INTO prior_invite FROM %2$I.admin_invitations WHERE tenant_id=p_tenant_id AND purpose='INITIAL_ADMIN' AND status IN ('PENDING','EXPIRED')
        ORDER BY version DESC,created_at DESC LIMIT 1 FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NO_PENDING_INVITATION'); END IF;
      SELECT email INTO admin_login FROM %1$I.users WHERE tenant_id=p_tenant_id AND id=prior_invite.user_id AND status='INVITED';
      IF NOT FOUND THEN RETURN jsonb_build_object('status','ADMIN_UNAVAILABLE'); END IF;
      next_version := prior_invite.version+1;
      prior_status := CASE WHEN prior_invite.status='EXPIRED' OR prior_invite.expires_at <= p_now THEN 'EXPIRED' ELSE 'REVOKED' END;
      UPDATE %2$I.admin_invitations SET status=prior_status,consumed_at=p_now WHERE id=prior_invite.id;
      INSERT INTO %2$I.admin_invitations(id,tenant_id,user_id,purpose,delivery_channel,token_hash,expires_at,version,status,actor_id,created_at)
        VALUES(p_invitation_id,p_tenant_id,prior_invite.user_id,'INITIAL_ADMIN','LOCAL_LINK',p_token_hash,p_expires_at,next_version,'PENDING',p_actor_id,p_now);
      INSERT INTO %2$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_invitation_id),p_actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_ADMIN_LOCAL_LINK_ISSUED',p_tenant_id,
          'admin_invitation',p_invitation_id,'SUCCESS',p_invitation_id,jsonb_build_object('version',next_version,'deliveryChannel','LOCAL_LINK','reissuedFrom',prior_invite.id),p_now);
      RETURN jsonb_build_object('status','ISSUED','invitationId',p_invitation_id,'adminUserId',prior_invite.user_id,'adminLogin',admin_login,'version',next_version,'expiresAt',p_expires_at);
    END $body$;
  $fn$, app_schema, control_schema);
END $$;
