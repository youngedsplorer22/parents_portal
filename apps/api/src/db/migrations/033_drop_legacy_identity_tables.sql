-- 033_drop_legacy_identity_tables.sql
-- Drop the remaining legacy identity tables superseded by login_details.
-- After this migration the only application tables are:
--   login_details, onboarding_details, school_details
--
-- email_verification_tokens references email_otps, so it must be dropped first.
-- schools has no FK from the new tables (school_details.school_id is unkeyed).

BEGIN;

-- 1. email_verification_tokens (FK to email_otps)
DROP TABLE IF EXISTS email_verification_tokens;

-- 2. email_otps (no remaining references after step 1)
DROP TABLE IF EXISTS email_otps;

-- 3. schools (school_details.school_id is unkeyed; no FK constraint to drop)
DROP TABLE IF EXISTS schools;

INSERT INTO schema_migrations (version, description)
VALUES ('033', 'drop_legacy_identity_tables')
ON CONFLICT (version) DO NOTHING;

COMMIT;
