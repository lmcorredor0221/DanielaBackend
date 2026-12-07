-- AP-03: aprovisionamiento inicial limitado para el servicio de control global.
-- Las funciones SECURITY DEFINER son la única capacidad del runtime para crear
-- una institución/identidad institucional; el runtime no recibe DML en public.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw') THEN
    CREATE ROLE platform_rw NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    CREATE ROLE platform_provisioner NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_rw' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'platform_rw no cumple el perfil de rol de capacidad';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner' AND (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole)) THEN
    RAISE EXCEPTION 'platform_provisioner no cumple el perfil de propietario';
  END IF;
END $$;

DO $$
DECLARE
  app_schema text := current_schema();
  control_schema text;
  actor_check text;
BEGIN
  control_schema := CASE WHEN app_schema='public' THEN 'platform_control' ELSE app_schema || '_platform_control' END;

  EXECUTE format('ALTER TABLE %I.audit_events ADD COLUMN IF NOT EXISTS actor_tenant_id VARCHAR(64)', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events ADD COLUMN IF NOT EXISTS actor_user_id VARCHAR(64)', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events DROP CONSTRAINT IF EXISTS platform_audit_actor_or_identity_hash_check', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events DROP CONSTRAINT IF EXISTS platform_audit_actor_type_check', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events ADD CONSTRAINT platform_audit_actor_type_check CHECK (
    (actor_id IS NOT NULL AND actor_username_hash IS NULL AND actor_tenant_id IS NULL AND actor_user_id IS NULL)
    OR (actor_id IS NULL AND actor_username_hash IS NOT NULL AND actor_tenant_id IS NULL AND actor_user_id IS NULL)
    OR (actor_id IS NULL AND actor_username_hash IS NULL AND actor_source = ''LOCAL_OPERATOR_CLI'' AND actor_tenant_id IS NULL AND actor_user_id IS NULL)
    OR (actor_id IS NULL AND actor_username_hash IS NULL AND actor_source = ''TENANT_USER'' AND actor_tenant_id = target_tenant_id AND actor_user_id IS NOT NULL)
  ) NOT VALID', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events VALIDATE CONSTRAINT platform_audit_actor_type_check', control_schema);
  EXECUTE format('ALTER TABLE %I.audit_events ADD CONSTRAINT platform_audit_tenant_user_fk FOREIGN KEY (actor_tenant_id,actor_user_id) REFERENCES %I.users(tenant_id,id) ON DELETE RESTRICT', control_schema, app_schema);

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner, platform_rw', app_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner, platform_rw', control_schema);
  EXECUTE format('GRANT platform_provisioner TO %I', current_user);
  EXECUTE format('GRANT SELECT,INSERT ON TABLE %I.tenants TO platform_provisioner', app_schema);
  EXECUTE format('GRANT UPDATE (status,updated_at,control_version) ON TABLE %I.tenants TO platform_provisioner', app_schema);
  EXECUTE format('GRANT SELECT,INSERT ON TABLE %I.users TO platform_provisioner', app_schema);
  EXECUTE format('GRANT UPDATE (status) ON TABLE %I.users TO platform_provisioner', app_schema);
  EXECUTE format('GRANT SELECT,INSERT ON TABLE %I.auth_identities TO platform_provisioner', app_schema);
  EXECUTE format('GRANT SELECT ON TABLE %I.principals TO platform_provisioner', control_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE ON TABLE %I.operations,%I.admin_invitations TO platform_provisioner', control_schema, control_schema);
  EXECUTE format('GRANT INSERT ON TABLE %I.audit_events TO platform_provisioner', control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_provision_initial_admin(
      p_actor_id text, p_operation_id text, p_idempotency_key text, p_request_hash text,
      p_tenant_id text, p_slug text, p_name text, p_admin_id text, p_admin_login text,
      p_admin_name text, p_invitation_id text, p_token_hash text, p_expires_at bigint, p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE existing_op record; result jsonb;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %2$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      SELECT * INTO existing_op FROM %2$I.operations
        WHERE actor_id=p_actor_id AND action='TENANT_PROVISION_INITIAL_ADMIN' AND idempotency_key=p_idempotency_key FOR UPDATE;
      IF FOUND THEN
        IF existing_op.request_hash <> p_request_hash THEN
          RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='IDEMPOTENCY_CONFLICT';
        END IF;
        IF existing_op.status='COMPLETED' THEN RETURN existing_op.result; END IF;
        RAISE EXCEPTION USING ERRCODE='P0001', MESSAGE='OPERATION_INCOMPLETE';
      END IF;
      IF p_slug !~ '^[a-z0-9]+(-[a-z0-9]+)*$' OR length(p_slug)>64 THEN
        RAISE EXCEPTION USING ERRCODE='22023', MESSAGE='INVALID_TENANT_SLUG';
      END IF;

      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      INSERT INTO %1$I.tenants(id,slug,name,domain,data_protection_mode,zero_data_retention,status,branding,regional,created_at,updated_at)
        VALUES(p_tenant_id,p_slug,p_name,'','MINORS_STRICT_LEY1581',TRUE,'PROVISIONING','{}'::jsonb,'{}'::jsonb,p_now,p_now);
      INSERT INTO %1$I.users(id,tenant_id,email,name,role,provider,status,created_at)
        VALUES(p_admin_id,p_tenant_id,p_admin_login,p_admin_name,'admin','local','INVITED',p_now);
      INSERT INTO %2$I.admin_invitations(id,tenant_id,user_id,purpose,delivery_channel,token_hash,expires_at,version,status,actor_id,created_at)
        VALUES(p_invitation_id,p_tenant_id,p_admin_id,'INITIAL_ADMIN','LOCAL_LINK',p_token_hash,p_expires_at,1,'PENDING',p_actor_id,p_now);
      result := jsonb_build_object('operationId',p_operation_id,'tenantId',p_tenant_id,'slug',p_slug,'adminUserId',p_admin_id,
        'adminLogin',p_admin_login,'invitationId',p_invitation_id,'status','COMPLETED','createdAt',p_now);
      INSERT INTO %2$I.operations(id,actor_id,action,target_tenant_id,idempotency_key,request_hash,status,result,created_at,updated_at)
        VALUES(p_operation_id,p_actor_id,'TENANT_PROVISION_INITIAL_ADMIN',p_tenant_id,p_idempotency_key,p_request_hash,'COMPLETED',result,p_now,p_now);
      INSERT INTO %2$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_operation_id),p_actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_PROVISION_INITIAL_ADMIN',p_tenant_id,
          'tenant',p_tenant_id,'SUCCESS',p_operation_id,jsonb_build_object('adminUserId',p_admin_id,'deliveryChannel','LOCAL_LINK'),p_now);
      RETURN result;
    END $body$;
  $fn$, app_schema, control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_issue_initial_admin_link(
      p_actor_id text,p_tenant_id text,p_invitation_id text,p_token_hash text,p_expires_at bigint,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE tenant_status text; prior_invite record; next_version integer; admin_login text;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM %2$I.principals WHERE id=p_actor_id AND status='ACTIVE') THEN
        RAISE EXCEPTION USING ERRCODE='42501', MESSAGE='PLATFORM_ACTOR_INACTIVE';
      END IF;
      SELECT status INTO tenant_status FROM %1$I.tenants WHERE id=p_tenant_id FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NOT_FOUND'); END IF;
      IF tenant_status <> 'PROVISIONING' THEN RETURN jsonb_build_object('status','TENANT_NOT_PROVISIONING'); END IF;
      PERFORM set_config('app.tenant_id',p_tenant_id,true);
      PERFORM set_config('app.current_tenant_id',p_tenant_id,true);
      SELECT * INTO prior_invite FROM %2$I.admin_invitations WHERE tenant_id=p_tenant_id AND purpose='INITIAL_ADMIN' AND status='PENDING'
        ORDER BY created_at DESC LIMIT 1 FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','NO_PENDING_INVITATION'); END IF;
      SELECT email INTO admin_login FROM %1$I.users WHERE tenant_id=p_tenant_id AND id=prior_invite.user_id AND status='INVITED';
      IF NOT FOUND THEN RETURN jsonb_build_object('status','ADMIN_UNAVAILABLE'); END IF;
      next_version := prior_invite.version+1;
      UPDATE %2$I.admin_invitations SET status='REVOKED',consumed_at=p_now WHERE id=prior_invite.id;
      INSERT INTO %2$I.admin_invitations(id,tenant_id,user_id,purpose,delivery_channel,token_hash,expires_at,version,status,actor_id,created_at)
        VALUES(p_invitation_id,p_tenant_id,prior_invite.user_id,'INITIAL_ADMIN','LOCAL_LINK',p_token_hash,p_expires_at,next_version,'PENDING',p_actor_id,p_now);
      INSERT INTO %2$I.audit_events(id,actor_id,actor_source,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(p_invitation_id),p_actor_id,'AUTHENTICATED_PRINCIPAL','TENANT_ADMIN_LOCAL_LINK_ISSUED',p_tenant_id,
          'admin_invitation',p_invitation_id,'SUCCESS',p_invitation_id,jsonb_build_object('version',next_version,'deliveryChannel','LOCAL_LINK'),p_now);
      RETURN jsonb_build_object('status','ISSUED','invitationId',p_invitation_id,'adminUserId',prior_invite.user_id,'adminLogin',admin_login,'version',next_version,'expiresAt',p_expires_at);
    END $body$;
  $fn$, app_schema, control_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.platform_activate_initial_admin(
      p_token_hash text,p_identity_id text,p_password_hash text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
    SET search_path = pg_catalog, %1$I AS $body$
    DECLARE invite record; tenant_status text; admin_login text; tenant_slug text; tenant_name text;
    BEGIN
      SELECT * INTO invite FROM %2$I.admin_invitations WHERE token_hash=p_token_hash FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','INVALID'); END IF;
      IF invite.status <> 'PENDING' THEN RETURN jsonb_build_object('status','USED'); END IF;
      IF invite.expires_at <= p_now THEN
        UPDATE %2$I.admin_invitations SET status='EXPIRED',consumed_at=p_now WHERE id=invite.id;
        RETURN jsonb_build_object('status','EXPIRED');
      END IF;
      SELECT status,slug,name INTO tenant_status,tenant_slug,tenant_name FROM %1$I.tenants WHERE id=invite.tenant_id FOR UPDATE;
      IF NOT FOUND OR tenant_status <> 'PROVISIONING' THEN RETURN jsonb_build_object('status','TENANT_UNAVAILABLE'); END IF;
      PERFORM set_config('app.tenant_id',invite.tenant_id,true);
      PERFORM set_config('app.current_tenant_id',invite.tenant_id,true);
      SELECT email INTO admin_login FROM %1$I.users WHERE tenant_id=invite.tenant_id AND id=invite.user_id AND status='INVITED' FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','ADMIN_UNAVAILABLE'); END IF;
      INSERT INTO %1$I.auth_identities(id,tenant_id,user_id,provider_type,provider_user_id,password_hash,created_at,updated_at)
        VALUES(p_identity_id,invite.tenant_id,invite.user_id,'LOCAL',admin_login,p_password_hash,p_now,p_now);
      UPDATE %1$I.users SET status='ACTIVE' WHERE tenant_id=invite.tenant_id AND id=invite.user_id;
      UPDATE %1$I.tenants SET status='ACTIVE',updated_at=p_now,control_version=control_version+1
        WHERE id=invite.tenant_id AND status='PROVISIONING';
      UPDATE %2$I.admin_invitations SET status='ACCEPTED',consumed_at=p_now WHERE id=invite.id;
      INSERT INTO %2$I.audit_events(id,actor_id,actor_source,actor_tenant_id,actor_user_id,action,target_tenant_id,entity,entity_id,outcome,correlation_id,metadata,created_at)
        VALUES('paud_'||md5(invite.id||':accepted'),NULL,'TENANT_USER',invite.tenant_id,invite.user_id,'INITIAL_ADMIN_ACTIVATED',invite.tenant_id,
          'admin_invitation',invite.id,'SUCCESS',invite.id,jsonb_build_object('tenantId',invite.tenant_id,'adminLogin',admin_login),p_now);
      RETURN jsonb_build_object('status','ACTIVATED','tenantId',invite.tenant_id,'tenantSlug',tenant_slug,'tenantName',tenant_name,'adminUserId',invite.user_id,'adminLogin',admin_login);
    END $body$;
  $fn$, app_schema, control_schema);

  EXECUTE format('ALTER FUNCTION %I.platform_provision_initial_admin(text,text,text,text,text,text,text,text,text,text,text,text,bigint,bigint) OWNER TO platform_provisioner', app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_issue_initial_admin_link(text,text,text,text,bigint,bigint) OWNER TO platform_provisioner', app_schema);
  EXECUTE format('ALTER FUNCTION %I.platform_activate_initial_admin(text,text,text,bigint) OWNER TO platform_provisioner', app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_provision_initial_admin(text,text,text,text,text,text,text,text,text,text,text,text,bigint,bigint) FROM PUBLIC', app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_issue_initial_admin_link(text,text,text,text,bigint,bigint) FROM PUBLIC', app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.platform_activate_initial_admin(text,text,text,bigint) FROM PUBLIC', app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_provision_initial_admin(text,text,text,text,text,text,text,text,text,text,text,text,bigint,bigint) TO platform_rw', app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_issue_initial_admin_link(text,text,text,text,bigint,bigint) TO platform_rw', app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.platform_activate_initial_admin(text,text,text,bigint) TO platform_rw', app_schema);
END $$;
