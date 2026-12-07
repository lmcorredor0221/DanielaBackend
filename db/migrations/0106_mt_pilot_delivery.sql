-- PA10b: durable, encrypted authentication email delivery before tenant selection.
-- The API and worker receive EXECUTE-only capabilities; neither role gets table DML.
DO $$
DECLARE
  app_schema text := current_schema();
  auth_schema text := current_schema() || '_auth_access';
  other_membership record;
BEGIN
  IF to_regnamespace(app_schema) IS NULL OR to_regnamespace(auth_schema) IS NULL THEN
    RAISE EXCEPTION 'PA10b requires app and auth-access schemas';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_access_capability') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_mail_executor') OR
     NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='app_rw') THEN
    RAISE EXCEPTION 'PA10b requires PA10a capability and app roles';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='auth_mail_executor_login') THEN
    CREATE ROLE auth_mail_executor_login NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
      NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 0 PASSWORD NULL;
  END IF;
  ALTER ROLE auth_mail_executor_login NOLOGIN NOINHERIT NOSUPERUSER NOBYPASSRLS
    NOCREATEDB NOCREATEROLE NOREPLICATION CONNECTION LIMIT 0 PASSWORD NULL;
  FOR other_membership IN
    SELECT granted.rolname
    FROM pg_auth_members membership
    JOIN pg_roles granted ON granted.oid=membership.roleid
    JOIN pg_roles member ON member.oid=membership.member
    WHERE member.rolname='auth_mail_executor_login'
      AND granted.rolname<>'auth_mail_executor'
  LOOP
    RAISE EXCEPTION 'auth_mail_executor_login has an unexpected role membership';
  END LOOP;
  GRANT auth_mail_executor TO auth_mail_executor_login;

  EXECUTE format('ALTER TABLE %I.email_deliveries ALTER COLUMN payload_ciphertext DROP NOT NULL',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_deliveries ALTER COLUMN payload_key_id DROP NOT NULL',auth_schema);
  EXECUTE format('ALTER TABLE %I.email_deliveries ADD COLUMN IF NOT EXISTS last_requested_at bigint',auth_schema);
  EXECUTE format('CREATE UNIQUE INDEX IF NOT EXISTS email_deliveries_one_per_flow_uq ON %I.email_deliveries(flow_id)',auth_schema);
  EXECUTE format('REVOKE ALL ON %I.email_flows,%I.email_deliveries FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor,auth_mail_executor_login',auth_schema,auth_schema);
  EXECUTE format('GRANT SELECT,INSERT,UPDATE,DELETE ON %I.email_flows,%I.email_deliveries TO auth_access_capability',auth_schema,auth_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO auth_mail_executor',auth_schema);
END $$;

DO $$
DECLARE
  auth_schema text := current_schema() || '_auth_access';
BEGIN
  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.enqueue_auth_email_delivery(
      p_delivery_id text,p_flow_id text,p_channel text,p_payload_ciphertext bytea,p_payload_key_id text,
      p_now bigint,p_expires_at bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; existing record;
    BEGIN
      IF p_delivery_id IS NULL OR p_delivery_id !~ '^[A-Za-z0-9_-]{12,64}$' OR
         p_flow_id IS NULL OR p_flow_id !~ '^[A-Za-z0-9_-]{12,64}$' OR
         p_channel NOT IN ('EMAIL_OTP','EMAIL_LINK') OR p_payload_ciphertext IS NULL OR
         octet_length(p_payload_ciphertext) NOT BETWEEN 29 AND 16384 OR
         p_payload_key_id IS NULL OR p_payload_key_id !~ '^[A-Za-z0-9_-]{1,32}$' OR
         p_now IS NULL OR p_expires_at IS NULL OR p_expires_at<=p_now OR p_expires_at>p_now+600000 THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      SELECT flow_id,channel,state,expires_at INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND OR f.state<>'PENDING' OR f.channel<>p_channel OR f.expires_at<=p_now OR p_expires_at>f.expires_at THEN
        RETURN jsonb_build_object('status','FLOW_NOT_DELIVERABLE');
      END IF;
      SELECT delivery_id,channel INTO existing FROM %1$I.email_deliveries WHERE flow_id=p_flow_id FOR UPDATE;
      IF FOUND THEN
        IF existing.delivery_id=p_delivery_id AND existing.channel=p_channel THEN
          RETURN jsonb_build_object('status','ALREADY_ENQUEUED');
        END IF;
        RETURN jsonb_build_object('status','DELIVERY_ALREADY_EXISTS');
      END IF;
      INSERT INTO %1$I.email_deliveries(delivery_id,flow_id,channel,payload_ciphertext,payload_key_id,status,
        attempt_count,next_attempt_at,created_at,updated_at,expires_at,last_requested_at)
      VALUES(p_delivery_id,p_flow_id,p_channel,p_payload_ciphertext,p_payload_key_id,'PENDING',0,p_now,p_now,p_now,p_expires_at,p_now)
      ON CONFLICT (flow_id) DO NOTHING;
      IF NOT FOUND THEN RETURN jsonb_build_object('status','DELIVERY_ALREADY_EXISTS'); END IF;
      RETURN jsonb_build_object('status','ENQUEUED','deliveryId',p_delivery_id);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.enqueue_auth_email_delivery(text,text,text,bytea,text,bigint,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.claim_auth_email_delivery(
      p_now bigint,p_batch integer,p_lease_id text,p_lease_ms integer
    ) RETURNS TABLE(delivery_id text,flow_id text,channel text,recipient text,payload_ciphertext bytea,
      payload_key_id text,expires_at bigint,lease_id text)
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    BEGIN
      IF p_now IS NULL OR p_batch NOT BETWEEN 1 AND 100 OR p_lease_id IS NULL OR
         p_lease_id !~ '^[A-Za-z0-9_-]{12,64}$' OR p_lease_ms NOT BETWEEN 1000 AND 120000 THEN
        RETURN;
      END IF;
      UPDATE %1$I.email_deliveries d SET status='UNKNOWN',lease_id=NULL,lease_expires_at=NULL,
        safe_error_code='LEASE_EXPIRED_UNKNOWN',updated_at=p_now
      WHERE d.status='SENDING' AND d.lease_expires_at<=p_now;

      RETURN QUERY
      WITH picked AS (
        SELECT d.delivery_id FROM %1$I.email_deliveries d
        JOIN %1$I.email_flows f ON f.flow_id=d.flow_id
        WHERE d.status='PENDING' AND d.next_attempt_at<=p_now AND d.expires_at>p_now
          AND d.payload_ciphertext IS NOT NULL AND f.state='PENDING' AND f.expires_at>p_now
        ORDER BY d.created_at,d.delivery_id LIMIT p_batch FOR UPDATE OF d SKIP LOCKED
      ), claimed AS (
        UPDATE %1$I.email_deliveries d SET status='SENDING',attempt_count=LEAST(d.attempt_count+1,5),
          lease_id=p_lease_id||'_'||substr(d.delivery_id,1,32),lease_expires_at=p_now+p_lease_ms,updated_at=p_now
        FROM picked WHERE d.delivery_id=picked.delivery_id
        RETURNING d.delivery_id,d.flow_id,d.channel,d.payload_ciphertext,d.payload_key_id,d.expires_at,d.lease_id
      )
      SELECT c.delivery_id::text,c.flow_id::text,c.channel::text,f.normalized_email::text,
        c.payload_ciphertext,c.payload_key_id::text,c.expires_at,c.lease_id::text
      FROM claimed c JOIN %1$I.email_flows f ON f.flow_id=c.flow_id;
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.claim_auth_email_delivery(bigint,integer,text,integer) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.finish_auth_email_delivery(
      p_delivery_id text,p_lease_id text,p_outcome text,p_safe_error_code text,p_now bigint
    ) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE d record; f record;
    BEGIN
      IF p_delivery_id IS NULL OR p_lease_id IS NULL OR p_outcome NOT IN ('SENT','UNKNOWN','FAILED') OR
         p_now IS NULL OR (p_safe_error_code IS NOT NULL AND p_safe_error_code !~ '^[A-Z0-9_]{1,48}$') THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      SELECT * INTO d FROM %1$I.email_deliveries WHERE delivery_id=p_delivery_id FOR UPDATE;
      IF NOT FOUND OR d.status<>'SENDING' OR d.lease_id<>p_lease_id THEN
        RETURN jsonb_build_object('status','STALE_LEASE');
      END IF;
      SELECT state,expires_at INTO f FROM %1$I.email_flows WHERE flow_id=d.flow_id FOR SHARE;
      IF d.expires_at<=p_now OR f.state<>'PENDING' OR f.expires_at<=p_now THEN
        UPDATE %1$I.email_deliveries SET status='EXPIRED',payload_ciphertext=NULL,payload_key_id=NULL,
          lease_id=NULL,lease_expires_at=NULL,safe_error_code='FLOW_EXPIRED',updated_at=p_now
        WHERE delivery_id=p_delivery_id;
        RETURN jsonb_build_object('status','EXPIRED');
      END IF;
      UPDATE %1$I.email_deliveries SET status=p_outcome,lease_id=NULL,lease_expires_at=NULL,
        sent_at=CASE WHEN p_outcome='SENT' THEN p_now ELSE sent_at END,
        safe_error_code=p_safe_error_code,updated_at=p_now
      WHERE delivery_id=p_delivery_id;
      RETURN jsonb_build_object('status',p_outcome);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.finish_auth_email_delivery(text,text,text,text,bigint) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.request_auth_email_resend(p_flow_id text,p_now bigint,p_cooldown_ms integer DEFAULT 60000)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE f record; d record;
    BEGIN
      IF p_flow_id IS NULL OR p_now IS NULL OR p_cooldown_ms NOT BETWEEN 1000 AND 600000 THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT');
      END IF;
      SELECT * INTO f FROM %1$I.email_flows WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND OR f.state<>'PENDING' OR f.expires_at<=p_now OR f.channel NOT IN ('EMAIL_OTP','EMAIL_LINK') THEN
        RETURN jsonb_build_object('status','FLOW_NOT_RESENDABLE');
      END IF;
      SELECT * INTO d FROM %1$I.email_deliveries WHERE flow_id=p_flow_id FOR UPDATE;
      IF NOT FOUND OR d.status NOT IN ('SENT','UNKNOWN','FAILED') OR d.payload_ciphertext IS NULL OR d.expires_at<=p_now THEN
        RETURN jsonb_build_object('status','DELIVERY_NOT_RESENDABLE');
      END IF;
      IF d.last_requested_at IS NOT NULL AND d.last_requested_at+p_cooldown_ms>p_now THEN
        RETURN jsonb_build_object('status','COOLDOWN');
      END IF;
      UPDATE %1$I.email_deliveries SET status='PENDING',next_attempt_at=p_now,last_requested_at=p_now,
        lease_id=NULL,lease_expires_at=NULL,safe_error_code=NULL,updated_at=p_now WHERE delivery_id=d.delivery_id;
      RETURN jsonb_build_object('status','QUEUED');
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.request_auth_email_resend(text,bigint,integer) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.expire_auth_access_payloads(p_now bigint,p_batch integer DEFAULT 100)
    RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I AS $body$
    DECLARE removed_count integer:=0; expired_count integer:=0;
    BEGIN
      IF p_now IS NULL OR p_batch NOT BETWEEN 1 AND 500 THEN
        RETURN jsonb_build_object('status','INVALID_ARGUMENT','removed',0,'expired',0);
      END IF;
      WITH stale AS (
        SELECT d.delivery_id FROM %1$I.email_deliveries d
        LEFT JOIN %1$I.email_flows f ON f.flow_id=d.flow_id
        WHERE d.payload_ciphertext IS NOT NULL AND
          (d.expires_at<=p_now OR f.flow_id IS NULL OR f.state IN ('VERIFIED','CONSUMED','EXPIRED','REVOKED'))
        ORDER BY d.expires_at,d.delivery_id LIMIT p_batch FOR UPDATE OF d SKIP LOCKED
      )
      UPDATE %1$I.email_deliveries d SET payload_ciphertext=NULL,payload_key_id=NULL,
        status=CASE WHEN d.status IN ('PENDING','SENDING') THEN 'EXPIRED' ELSE d.status END,
        lease_id=NULL,lease_expires_at=NULL,safe_error_code=CASE WHEN d.status IN ('PENDING','SENDING') THEN 'FLOW_EXPIRED' ELSE d.safe_error_code END,
        updated_at=p_now FROM stale WHERE d.delivery_id=stale.delivery_id;
      GET DIAGNOSTICS removed_count=ROW_COUNT;
      SELECT count(*)::integer INTO expired_count FROM %1$I.email_deliveries d
      WHERE d.status='EXPIRED' AND d.updated_at=p_now;
      RETURN jsonb_build_object('status','OK','removed',removed_count,'expired',expired_count);
    END
    $body$
  $fn$,auth_schema);
  EXECUTE format('ALTER FUNCTION %I.expire_auth_access_payloads(bigint,integer) OWNER TO auth_access_capability',auth_schema);

  EXECUTE format('REVOKE ALL ON FUNCTION %I.enqueue_auth_email_delivery(text,text,text,bytea,text,bigint,bigint) FROM PUBLIC,platform_rw,platform_provisioner,auth_mail_executor,auth_mail_executor_login',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.claim_auth_email_delivery(bigint,integer,text,integer) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor_login',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.finish_auth_email_delivery(text,text,text,text,bigint) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor_login',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.request_auth_email_resend(text,bigint,integer) FROM PUBLIC,platform_rw,platform_provisioner,auth_mail_executor,auth_mail_executor_login',auth_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.expire_auth_access_payloads(bigint,integer) FROM PUBLIC,app_rw,platform_rw,platform_provisioner,auth_mail_executor_login',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.enqueue_auth_email_delivery(text,text,text,bytea,text,bigint,bigint) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.request_auth_email_resend(text,bigint,integer) TO app_rw',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.claim_auth_email_delivery(bigint,integer,text,integer) TO auth_mail_executor',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.finish_auth_email_delivery(text,text,text,text,bigint) TO auth_mail_executor',auth_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.expire_auth_access_payloads(bigint,integer) TO auth_mail_executor',auth_schema);
  EXECUTE format('COMMENT ON FUNCTION %I.enqueue_auth_email_delivery(text,text,text,bytea,text,bigint,bigint) IS %L',auth_schema,'PA10b: enqueue payload already AEAD-encrypted; caller owns the encompassing flow transaction.');
  EXECUTE format('COMMENT ON FUNCTION %I.claim_auth_email_delivery(bigint,integer,text,integer) IS %L',auth_schema,'PA10b: atomically claim bounded auth deliveries; caller must not hold SQL locks during SMTP.');
  EXECUTE format('COMMENT ON FUNCTION %I.expire_auth_access_payloads(bigint,integer) IS %L',auth_schema,'PA10b: delete encrypted auth payloads after flow verification/revocation or TTL.');
END $$;
