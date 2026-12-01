-- 034_drop_all_legacy_tables.sql
-- Final simplification: reduce the public schema to exactly three application tables:
--   login_details, onboarding_details, school_details
--
-- Migration history is transferred from schema_migrations into the
-- _migrations_@internal.invalid system row in login_details before that table is dropped.
-- The migrate.js runner's post-034 fallback appends the 034 entry itself.
--
-- Drop order respects FK constraints:
--   auth_refresh_tokens → auth_sessions → parent_registrations
--   staff_refresh_tokens → staff_sessions → staff_users
--   password_credentials → parent_registrations
--   audit_log, declaration_texts, password_login_attempts, staff_login_attempts (no inbound FKs)
--   schema_migrations (last, after history is saved)

-- Step 1: add metadata column to login_details for system-row storage.
ALTER TABLE login_details ADD COLUMN IF NOT EXISTS metadata jsonb NOT NULL DEFAULT 'null'::jsonb;

-- Step 2: create the _migrations_ system row with history copied from schema_migrations.
-- ON CONFLICT updates so a re-run is idempotent.
INSERT INTO login_details (email_normalized, role, first_name, last_name, disabled_at, metadata)
SELECT
  '_migrations_@internal.invalid',
  'system',
  'Migration',
  'Tracker',
  '-infinity'::timestamptz,
  jsonb_build_object(
    'migrations',
    COALESCE(
      (SELECT jsonb_agg(jsonb_build_object('name', name, 'checksum', checksum, 'applied_at', applied_at) ORDER BY name)
         FROM schema_migrations),
      '[]'::jsonb
    )
  )
ON CONFLICT (email_normalized) DO UPDATE
  SET metadata = EXCLUDED.metadata;

-- Step 3: drop legacy tables in FK-safe order.
DROP TABLE IF EXISTS auth_refresh_tokens;
DROP TABLE IF EXISTS auth_sessions;
DROP TABLE IF EXISTS staff_refresh_tokens;
DROP TABLE IF EXISTS staff_sessions CASCADE;
DROP TABLE IF EXISTS password_credentials;
DROP TABLE IF EXISTS parent_registrations CASCADE;
DROP TABLE IF EXISTS staff_users CASCADE;
DROP TABLE IF EXISTS audit_log;
DROP TABLE IF EXISTS declaration_texts;
DROP TABLE IF EXISTS password_login_attempts;
DROP TABLE IF EXISTS staff_login_attempts;

-- Step 4: drop schema_migrations last (history already in login_details).
DROP TABLE IF EXISTS schema_migrations;
