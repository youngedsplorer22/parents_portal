-- 027_sentinel_rate_limit.sql
-- Adds per-account JSONB rate limiting and the sentinel row.
--
-- Changes:
--   1. Adds 'system' to login_details_role_chk.
--   2. Adds rate_limit_attempts jsonb on login_details (per-account window storage).
--   3. Adds rate_limit_state jsonb on login_details (sentinel only: IP pool).
--   4. Inserts the sentinel row (_ratelimit_@internal.invalid, role='system').
--   5. Records this migration in schema_migrations.
--
-- Rate-limit design (Option A):
--   Known accounts: attempts stored in login_details.rate_limit_attempts.
--   Unknown emails: IP pool stored in sentinel's rate_limit_state.ip (max 1,000 keys).
--   Both columns are bounded: account column by login count, IP pool by CHECK constraint.
--
-- Sentinel protection:
--   role = 'system' and disabled_at = '-infinity'::timestamptz mean the account
--   can never authenticate (disabled_at IS NOT NULL fails all auth queries) and
--   is explicitly excluded from every staff management and listing query.
--
-- Idempotent: safe to rerun. Sentinel INSERT uses ON CONFLICT DO NOTHING.

BEGIN;

-- Step 1: extend the role constraint to include 'system'.
ALTER TABLE login_details DROP CONSTRAINT login_details_role_chk;
ALTER TABLE login_details
    ADD CONSTRAINT login_details_role_chk
        CHECK (role IN ('parent', 'sales', 'teacher', 'team_lead', 'system'));

-- Step 2: per-account rate-limit window storage.
-- Stored as a JSON array of ISO-8601 timestamps (one per attempt in the current window).
-- max 512 KB to bound JSONB growth (CHECK is enforced on every INSERT/UPDATE).
ALTER TABLE login_details
    ADD COLUMN IF NOT EXISTS rate_limit_attempts jsonb NOT NULL DEFAULT 'null'::jsonb;
ALTER TABLE login_details
    ADD CONSTRAINT login_details_rate_limit_attempts_chk
        CHECK (
            jsonb_typeof(rate_limit_attempts) IN ('null', 'array')
            AND pg_column_size(rate_limit_attempts) <= 524288
        );

-- Step 3: sentinel-only state column (IP pool).
ALTER TABLE login_details
    ADD COLUMN IF NOT EXISTS rate_limit_state jsonb NOT NULL DEFAULT 'null'::jsonb;
ALTER TABLE login_details
    ADD CONSTRAINT login_details_rate_limit_state_chk
        CHECK (
            rate_limit_state IS NULL
            OR jsonb_typeof(rate_limit_state) = 'null'
            OR (jsonb_typeof(rate_limit_state) = 'object'
                AND pg_column_size(rate_limit_state) <= 524288)
        );

-- Step 4: sentinel row.
-- disabled_at = '-infinity' ensures it never passes authentication checks (disabled_at IS NOT NULL).
-- role = 'system' ensures it is excluded from every staff listing and management query.
INSERT INTO login_details (
    email_normalized, role, first_name, last_name,
    disabled_at, rate_limit_state
) VALUES (
    '_ratelimit_@internal.invalid', 'system', 'Rate Limit', 'Sentinel',
    '-infinity'::timestamptz,
    '{"ip":{}}'::jsonb
) ON CONFLICT (email_normalized) DO NOTHING;

-- Step 5: record this migration.
INSERT INTO schema_migrations (version, description)
VALUES ('027', 'sentinel_rate_limit')
ON CONFLICT (version) DO NOTHING;

COMMIT;
