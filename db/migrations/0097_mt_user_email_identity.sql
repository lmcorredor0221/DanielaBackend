DO $$
DECLARE
  collision_groups bigint;
BEGIN
  SELECT count(*) INTO collision_groups
    FROM (
      SELECT tenant_id, lower(btrim(email)) AS normalized_email
        FROM users
       GROUP BY tenant_id, lower(btrim(email))
      HAVING count(*) > 1
    ) AS collisions;

  IF collision_groups > 0 THEN
    RAISE EXCEPTION 'Email identity migration blocked: % normalized collision group(s); run audit-user-email-collisions.mjs and resolve explicitly.',
      collision_groups
      USING ERRCODE = '23505',
            CONSTRAINT = 'uq_users_tenant_normalized_email';
  END IF;
END
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uq_users_tenant_normalized_email
  ON users (tenant_id, lower(btrim(email)));
