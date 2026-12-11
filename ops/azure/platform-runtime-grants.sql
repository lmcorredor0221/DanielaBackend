-- Authentication privileges already exercised by
-- apps/api/test/helpers/platform-role.js, applied to the production capability.
-- Public data remains accessible only through the versioned DEFINER functions.
GRANT USAGE ON SCHEMA public,platform_control TO platform_rw;
GRANT SELECT ON platform_control.principals,platform_control.identities,platform_control.sessions TO platform_rw;
GRANT INSERT ON platform_control.principals,platform_control.identities TO platform_rw;
GRANT INSERT,UPDATE ON platform_control.sessions TO platform_rw;
GRANT INSERT ON platform_control.audit_events TO platform_rw;
GRANT SELECT,INSERT,UPDATE,DELETE ON platform_control.login_rate_limits TO platform_rw;
GRANT UPDATE(password_hash,updated_at) ON platform_control.identities TO platform_rw;
GRANT UPDATE(credential_version,updated_at) ON platform_control.principals TO platform_rw;
