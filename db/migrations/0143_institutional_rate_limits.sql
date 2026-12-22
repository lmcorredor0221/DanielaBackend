-- 0007 introduced this table after the initial institutional grants.
-- The API increments/reset counters and removes expired entries. Never grant
-- TRUNCATE, platform access, or privileges on future tables.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE rate_limits TO app_rw;
