-- 033_drop_legacy_identity_tables.sql
-- Drop the remaining legacy identity tables superseded by login_details.
-- After this migration the only application tables are:
--   login_details, onboarding_details, school_details
--
-- email_verification_tokens references email_otps, so it must be dropped first.
-- schools has no FK from the new tables (school_details.school_id is unkeyed).

-- 1. email_verification_tokens (FK to email_otps; CASCADE drops parent_registrations_token_fk)
DROP TABLE IF EXISTS email_verification_tokens CASCADE;

-- 2. email_otps (no remaining references after step 1)
DROP TABLE IF EXISTS email_otps;

-- 3. schools (school_details.school_id is unkeyed; no FK constraint to drop)
DROP TABLE IF EXISTS schools;

