-- AP-10-02b: preserve pre-context OIDC lookup and signed downloads without
-- giving the institutional runtime cross-tenant table SELECT.
DO $$
DECLARE
  app_schema text := current_schema();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='platform_provisioner') THEN
    RAISE EXCEPTION 'AP-10-02b requires platform_provisioner';
  END IF;
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO platform_provisioner',app_schema);
  EXECUTE format('GRANT SELECT ON %I.tenants TO platform_provisioner',app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.lookup_tenant_for_auth(p_slug text, p_tenant_id text DEFAULT NULL)
    RETURNS TABLE(id varchar,slug varchar,status varchar)
    LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,%1$I
    AS $body$
      SELECT t.id,t.slug,t.status FROM %1$I.tenants t
      WHERE (p_tenant_id IS NOT NULL AND p_tenant_id<>'' AND t.id=p_tenant_id)
         OR (p_tenant_id IS NULL AND p_slug IS NOT NULL AND p_slug<>'' AND t.slug=p_slug)
      LIMIT 1
    $body$
  $fn$,app_schema);
  EXECUTE format('ALTER FUNCTION %I.lookup_tenant_for_auth(text,text) OWNER TO platform_provisioner',app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.lookup_tenant_for_auth(text,text) FROM PUBLIC,platform_rw,platform_provisioner',app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.lookup_tenant_for_auth(text,text) TO app_rw',app_schema);

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='file_download_lookup') THEN
    CREATE ROLE file_download_lookup NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='file_download_lookup' AND
      (rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)) THEN
    RAISE EXCEPTION 'file_download_lookup no cumple el perfil no-login de privilegio mínimo';
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO file_download_lookup',app_schema);
  EXECUTE format('GRANT SELECT(id,tenant_id,filename,mime_type,size_bytes,storage_key,sha256) ON %I.files TO file_download_lookup',app_schema);
  EXECUTE format('DROP POLICY IF EXISTS signed_download_lookup ON %I.files',app_schema);
  EXECUTE format($policy$
    CREATE POLICY signed_download_lookup ON %1$I.files FOR SELECT TO file_download_lookup
      USING (id=current_setting('app.signed_download_file_id',true))
  $policy$,app_schema);

  EXECUTE format($fn$
    CREATE OR REPLACE FUNCTION %1$I.lookup_signed_file_metadata(p_file_id text)
    RETURNS TABLE(id varchar,tenant_id varchar,filename varchar,mime_type varchar,size_bytes bigint,
                  storage_key varchar,sha256 char(64))
    LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,%1$I
    AS $body$
    BEGIN
      IF p_file_id IS NULL OR length(p_file_id)<1 OR length(p_file_id)>64 THEN RETURN; END IF;
      PERFORM set_config('app.signed_download_file_id',p_file_id,true);
      RETURN QUERY SELECT f.id,f.tenant_id,f.filename,f.mime_type,f.size_bytes,f.storage_key,f.sha256
        FROM %1$I.files f WHERE f.id=p_file_id;
    END
    $body$
  $fn$,app_schema);
  EXECUTE format('ALTER FUNCTION %I.lookup_signed_file_metadata(text) OWNER TO file_download_lookup',app_schema);
  EXECUTE format('REVOKE ALL ON FUNCTION %I.lookup_signed_file_metadata(text) FROM PUBLIC,file_download_lookup,platform_rw,platform_provisioner',app_schema);
  EXECUTE format('GRANT EXECUTE ON FUNCTION %I.lookup_signed_file_metadata(text) TO app_rw',app_schema);
END $$;
