-- 026_data_migration.sql
-- Migrates all application data from 25 legacy tables into the five-table schema.
--
-- WHAT IS MIGRATED
--   parent_registrations + password_credentials  → login_details (role = 'parent')
--   staff_users                                  → login_details (role = sales/teacher/team_lead)
--   schools + trips + school_logos
--     + portal_deployments + trip_links
--     + trip_itinerary_items + trip_documents
--     + drive_folders                            → school_details
--   trip_enrolments + onboarding_forms
--     + registration_pdfs                        → onboarding_details
--   migration history                            → schema_migrations (new table, created here)
--
-- WHAT IS NOT MIGRATED (intentional)
--   auth_sessions, auth_refresh_tokens,
--   staff_sessions, staff_refresh_tokens,
--   email_otps, email_verification_tokens        — sessions and OTPs are short-lived;
--                                                   all users will re-sign-in after cutover.
--   password_login_attempts,
--   staff_login_attempts, trip_link_lookups      — ephemeral rate-limit data, no value.
--
-- IDEMPOTENT: safe to rerun. All INSERT statements use ON CONFLICT DO NOTHING.
-- Does NOT drop any legacy table.
-- Expects migrations 023, 024, 025 already applied.
--
-- After this migration the application code is switched to read/write the five-table schema
-- only. Legacy tables are left in place as read-only backups until DROP TABLE is approved.

BEGIN;

-- ============================================================
-- schema_migrations
-- ============================================================
CREATE TABLE IF NOT EXISTS schema_migrations (
    version     text        PRIMARY KEY,
    applied_at  timestamptz NOT NULL DEFAULT now(),
    description text
);

INSERT INTO schema_migrations (version, description) VALUES
  ('001', 'email_otp'),
  ('002', 'parent_registrations'),
  ('003', 'auth_sessions'),
  ('004', 'onboarding_forms'),
  ('005', 'password_credentials'),
  ('006', 'password_reset_purpose'),
  ('007', 'staff_auth'),
  ('008', 'schools_trips_links'),
  ('009', 'audit_log'),
  ('010', 'registration_trip_link'),
  ('011', 'trip_enrolments'),
  ('012', 'staff_password'),
  ('013', 'school_branch'),
  ('014', 'public_trip_pages'),
  ('015', 'declaration_signature_school_logo'),
  ('016', 'pdf_storage'),
  ('017', 'access_refresh_tokens'),
  ('018', 'trip_live_location'),
  ('019', 'registration_variant_columns'),
  ('020', 'itinerary_assignments_portal_binding'),
  ('021', 'drop_staff_trip_assignments'),
  ('022', 'trip_documents'),
  ('023', 'five_table_schema'),
  ('024', 'sales_assigned'),
  ('025', 'staff_login_otp'),
  ('026', 'data_migration')
ON CONFLICT (version) DO NOTHING;

-- ============================================================
-- login_details — parent accounts
-- ============================================================
-- Preserves parent_registrations.id as login_details.id so that any
-- already-dual-written onboarding_details rows (which reference
-- login_details.id) continue to match without an id-remap step.
-- For parents registered before migration 023, this inserts a new row
-- using their registration UUID.

INSERT INTO login_details (
    id, email_normalized, role,
    first_name, last_name, phone,
    password_hash, email_verified_at,
    created_at, updated_at
)
SELECT
    r.id,
    r.email_normalized,
    'parent',
    r.first_name,
    r.last_name,
    r.phone,
    c.password_hash,
    r.email_verified_at,
    r.created_at,
    r.created_at
FROM parent_registrations r
LEFT JOIN password_credentials c ON c.registration_id = r.id
ON CONFLICT (email_normalized) DO NOTHING;

-- ============================================================
-- login_details — staff accounts
-- ============================================================
-- display_name is a single string; split at the first space.
-- If no space, first_name = last_name = display_name (safe fallback).

INSERT INTO login_details (
    id, email_normalized, role,
    first_name, last_name, phone,
    password_hash, disabled_at,
    created_at, updated_at
)
SELECT
    su.id,
    su.email_normalized,
    su.role,
    CASE WHEN position(' ' IN su.display_name) > 0
         THEN split_part(su.display_name, ' ', 1)
         ELSE su.display_name
    END AS first_name,
    CASE WHEN position(' ' IN su.display_name) > 0
         THEN trim(substring(su.display_name FROM position(' ' IN su.display_name) + 1))
         ELSE su.display_name
    END AS last_name,
    NULL AS phone,
    su.password_hash,
    su.disabled_at,
    su.created_at,
    COALESCE(su.changed_at, su.created_at)
FROM staff_users su
ON CONFLICT (email_normalized) DO NOTHING;

-- ============================================================
-- school_details — ensure all trips are present
-- ============================================================
-- createTrip() already dual-writes new trips; this catches trips created
-- before the dual-write was added (pre-migration 023).

INSERT INTO school_details (
    school_key, branch_key, trip_key,
    school_name, branch_name,
    trip_title, tour_type, destination, payment_mode, academic_year,
    status, opens_at, closes_at,
    public_registration
)
SELECT
    s.slug,
    COALESCE(s.branch_slug, 'main'),
    t.slug,
    s.name,
    s.branch,
    t.title,
    t.tour_type,
    t.destination,
    t.payment_mode,
    t.academic_year,
    t.status,
    t.opens_at,
    t.closes_at,
    t.public_registration
FROM trips t
JOIN schools s ON s.id = t.school_id
ON CONFLICT (school_key, branch_key, trip_key) DO NOTHING;

-- ============================================================
-- school_details — sync mutable trip fields
-- ============================================================
-- Covers any trip updated after school_details was created but before
-- all UPDATE paths were dual-writing (belt-and-suspenders sync).

UPDATE school_details sd
SET
    school_name       = s.name,
    branch_name       = s.branch,
    trip_title        = t.title,
    tour_type         = t.tour_type,
    destination       = t.destination,
    payment_mode      = t.payment_mode,
    academic_year     = t.academic_year,
    status            = t.status,
    opens_at          = t.opens_at,
    closes_at         = t.closes_at,
    public_registration = t.public_registration,
    updated_at        = clock_timestamp()
FROM trips t
JOIN schools s ON s.id = t.school_id
WHERE sd.school_key  = s.slug
  AND sd.branch_key  = COALESCE(s.branch_slug, 'main')
  AND sd.trip_key    = t.slug;

-- ============================================================
-- school_details — school logos
-- ============================================================

UPDATE school_details sd
SET
    school_logo_data       = l.data,
    school_logo_type       = l.content_type,
    school_logo_updated_at = l.updated_at
FROM schools s
JOIN school_logos l ON l.school_id = s.id
WHERE sd.school_key = s.slug
  AND sd.branch_key = COALESCE(s.branch_slug, 'main')
  AND sd.school_logo_data IS NULL;

-- ============================================================
-- school_details — portal deployment flags
-- ============================================================
-- Reset all, then set only the trips listed in portal_deployments.
-- Respects the partial unique index (at most one deployed per template_key).

UPDATE school_details SET is_deployed = false WHERE is_deployed = true;

UPDATE school_details sd
SET is_deployed = true
FROM portal_deployments pd
JOIN trips t ON t.id = pd.trip_id
JOIN schools s ON s.id = t.school_id
WHERE sd.school_key  = s.slug
  AND sd.branch_key  = COALESCE(s.branch_slug, 'main')
  AND sd.trip_key    = t.slug
  AND pd.template_key = sd.template_key;

-- ============================================================
-- school_details.sales_assigned — remap staff_users.id → login_details.id
-- ============================================================
-- Migration 024 populated sales_assigned using staff_users.id values.
-- After inserting staff into login_details above, their UUIDs match
-- (staff_users.id preserved as login_details.id via the INSERT above),
-- so the existing values are already correct. This UPDATE is a no-op
-- when the ids match, but runs as a safeguard.

UPDATE school_details sd
SET sales_assigned = (
    SELECT array_agg(ld.id ORDER BY ld.id)
    FROM unnest(sd.sales_assigned) AS old_id
    JOIN staff_users su ON su.id = old_id
    JOIN login_details ld ON ld.email_normalized = su.email_normalized
)
WHERE sales_assigned IS NOT NULL AND array_length(sales_assigned, 1) > 0;

-- ============================================================
-- school_details — itinerary JSONB
-- ============================================================

UPDATE school_details sd
SET itinerary = sub.items
FROM (
    SELECT
        s.slug AS school_key,
        COALESCE(s.branch_slug, 'main') AS branch_key,
        t.slug AS trip_key,
        jsonb_agg(
            jsonb_build_object(
                'id',                  i.id,
                'day_number',          i.day_number,
                'position',            i.position,
                'title',               i.title,
                'details',             i.details,
                'created_by_login_id', NULL,
                'updated_by_login_id', NULL,
                'created_at',          i.created_at,
                'updated_at',          i.updated_at
            )
            ORDER BY i.day_number, i.position, i.created_at, i.id
        ) AS items
    FROM trip_itinerary_items i
    JOIN trips t ON t.id = i.trip_id
    JOIN schools s ON s.id = t.school_id
    GROUP BY s.slug, s.branch_slug, t.slug
) sub
WHERE sd.school_key = sub.school_key
  AND sd.branch_key = sub.branch_key
  AND sd.trip_key   = sub.trip_key;

-- ============================================================
-- school_details — documents JSONB
-- ============================================================

UPDATE school_details sd
SET documents = sub.docs
FROM (
    SELECT
        s.slug AS school_key,
        COALESCE(s.branch_slug, 'main') AS branch_key,
        t.slug AS trip_key,
        jsonb_agg(
            jsonb_build_object(
                'id',                   d.id,
                'document_type',        d.document_type,
                'display_name',         d.display_name,
                'mime_type',            d.mime_type,
                'size_bytes',           d.size_bytes,
                'drive_file_id',        d.drive_file_id,
                'drive_account',        d.drive_account,
                'sha256',               d.sha256,
                'uploaded_by_login_id', NULL,
                'uploaded_at',          d.uploaded_at
            )
            ORDER BY d.uploaded_at DESC, d.id
        ) AS docs
    FROM trip_documents d
    JOIN trips t ON t.id = d.trip_id
    JOIN schools s ON s.id = t.school_id
    GROUP BY s.slug, s.branch_slug, t.slug
) sub
WHERE sd.school_key = sub.school_key
  AND sd.branch_key = sub.branch_key
  AND sd.trip_key   = sub.trip_key;

-- ============================================================
-- school_details — drive_folders JSONB
-- ============================================================
-- drive_folders table uses destination+folder_key; the JSONB uses
-- "destination/folder_key" → "drive_folder_id".

UPDATE school_details sd
SET drive_folders = sub.folders
FROM (
    SELECT
        s.slug AS school_key,
        COALESCE(s.branch_slug, 'main') AS branch_key,
        t.slug AS trip_key,
        jsonb_object_agg(
            df.destination || '/' || df.folder_key,
            df.drive_folder_id
        ) AS folders
    FROM drive_folders df
    JOIN trips t ON (
        df.folder_key = 'trip:' || t.id::text OR
        df.folder_key = 'school:' || t.school_id::text OR
        df.folder_key IN ('root', 'registrations')
    )
    JOIN schools s ON s.id = t.school_id
    GROUP BY s.slug, s.branch_slug, t.slug
) sub
WHERE sd.school_key = sub.school_key
  AND sd.branch_key = sub.branch_key
  AND sd.trip_key   = sub.trip_key
  AND sd.drive_folders = '{}'::jsonb;

-- ============================================================
-- school_details — access_links JSONB (trip_links)
-- ============================================================
-- trip_links stores secret tokens; migrate active/unexpired links only.
-- Revoked links are excluded (clients with them get a clean "not found").

UPDATE school_details sd
SET access_links = sub.links
FROM (
    SELECT
        s.slug AS school_key,
        COALESCE(s.branch_slug, 'main') AS branch_key,
        t.slug AS trip_key,
        jsonb_object_agg(
            l.token_hash,
            jsonb_build_object(
                'id',                  l.id,
                'hint',                right(l.token_hash, 4),
                'label',               COALESCE(l.label, ''),
                'expires_at',          l.expires_at,
                'revoked_at',          l.revoked_at,
                'revoked_by_login_id', NULL,
                'created_by_login_id', NULL,
                'created_at',          l.created_at
            )
        ) AS links
    FROM trip_links l
    JOIN trips t ON t.id = l.trip_id
    JOIN schools s ON s.id = t.school_id
    WHERE l.revoked_at IS NULL
      AND (l.expires_at IS NULL OR l.expires_at > now())
    GROUP BY s.slug, s.branch_slug, t.slug
) sub
WHERE sd.school_key = sub.school_key
  AND sd.branch_key = sub.branch_key
  AND sd.trip_key   = sub.trip_key
  AND sd.access_links = '{}'::jsonb;

-- ============================================================
-- onboarding_details — trip-linked enrolments
-- ============================================================
-- Merges trip_enrolments + onboarding_forms + registration_pdfs.
-- Uses login_details.id as the owner (via email_normalized join).
-- Preserves form id as onboarding_details.id when a form exists;
-- falls back to gen_random_uuid() for enrolments with no form yet.
-- ON CONFLICT targets the partial unique index on (login_id, school_key,
-- branch_key, trip_key) WHERE school_key IS NOT NULL.

INSERT INTO onboarding_details (
    id, login_id, school_key, branch_key, trip_key,
    participant_role, legacy_school_name, registration_ip, registered_at,
    tour_type, payment_mode,
    status, data, current_section, progress_percent, version,
    declaration_version, declaration_body, declaration_accepted_at, signature_name,
    pdf,
    created_at, updated_at, submitted_at
)
SELECT
    COALESCE(f.id, gen_random_uuid()),
    ld.id,
    s.slug,
    COALESCE(s.branch_slug, 'main'),
    t.slug,
    -- participant_role: parent_registrations.role stores 'Student'/'Teacher'/'Team Leader';
    -- onboarding_details requires lowercase 'student'/'teacher'/'team_leader'.
    CASE r.role
      WHEN 'Student'     THEN 'student'
      WHEN 'Teacher'     THEN 'teacher'
      WHEN 'Team Leader' THEN 'team_leader'
      ELSE 'student'
    END,
    NULL AS legacy_school_name,
    NULL AS registration_ip,
    e.created_at AS registered_at,
    COALESCE(f.tour_type, t.tour_type),
    t.payment_mode,
    COALESCE(f.status, 'draft'),
    COALESCE(f.data, '{}'::jsonb),
    f.current_section,
    COALESCE(f.progress_percent, 0),
    COALESCE(f.version, 1),
    f.declaration_version,
    dt.body AS declaration_body,
    f.declaration_accepted_at,
    f.signature_name,
    CASE WHEN rp.form_id IS NOT NULL THEN
        jsonb_build_object(
            'status',           rp.status,
            'destination',      rp.destination,
            'drive_file_id',    rp.drive_file_id,
            'sha256',           rp.sha256,
            'attempts',         rp.attempts,
            'last_attempt_at',  rp.last_attempt_at,
            'next_retry_at',    rp.next_retry_at,
            'stored_at',        rp.stored_at,
            'last_error_code',  rp.last_error_code
        )
    ELSE NULL END AS pdf,
    e.created_at,
    COALESCE(f.updated_at, e.created_at),
    f.submitted_at
FROM trip_enrolments e
JOIN parent_registrations r ON r.id = e.registration_id
JOIN login_details ld ON ld.email_normalized = r.email_normalized
JOIN trips t ON t.id = e.trip_id
JOIN schools s ON s.id = t.school_id
LEFT JOIN onboarding_forms f ON f.enrolment_id = e.id
LEFT JOIN registration_pdfs rp ON rp.form_id = f.id
LEFT JOIN declaration_texts dt ON dt.version = f.declaration_version
ON CONFLICT (login_id, school_key, branch_key, trip_key) WHERE school_key IS NOT NULL
DO NOTHING;

-- ============================================================
-- onboarding_details — legacy forms (no enrolment)
-- ============================================================
-- Forms from before trips existed: enrolment_id IS NULL in onboarding_forms.

INSERT INTO onboarding_details (
    id, login_id,
    school_key, branch_key, trip_key,
    participant_role, legacy_school_name, registration_ip, registered_at,
    tour_type, payment_mode,
    status, data, current_section, progress_percent, version,
    declaration_version, declaration_body, declaration_accepted_at, signature_name,
    pdf,
    created_at, updated_at, submitted_at
)
SELECT
    f.id,
    ld.id,
    NULL, NULL, NULL,
    CASE r.role
      WHEN 'Student'     THEN 'student'
      WHEN 'Teacher'     THEN 'teacher'
      WHEN 'Team Leader' THEN 'team_leader'
      ELSE 'student'
    END,
    r.school AS legacy_school_name,
    NULL,
    r.created_at,
    f.tour_type,
    'none',
    f.status,
    f.data,
    f.current_section,
    f.progress_percent,
    f.version,
    f.declaration_version,
    dt.body,
    f.declaration_accepted_at,
    f.signature_name,
    CASE WHEN rp.form_id IS NOT NULL THEN
        jsonb_build_object(
            'status',           rp.status,
            'destination',      rp.destination,
            'drive_file_id',    rp.drive_file_id,
            'sha256',           rp.sha256,
            'attempts',         rp.attempts,
            'last_attempt_at',  rp.last_attempt_at,
            'next_retry_at',    rp.next_retry_at,
            'stored_at',        rp.stored_at,
            'last_error_code',  rp.last_error_code
        )
    ELSE NULL END,
    f.created_at,
    f.updated_at,
    f.submitted_at
FROM onboarding_forms f
JOIN parent_registrations r ON r.id = f.registration_id
JOIN login_details ld ON ld.email_normalized = r.email_normalized
LEFT JOIN registration_pdfs rp ON rp.form_id = f.id
LEFT JOIN declaration_texts dt ON dt.version = f.declaration_version
WHERE f.enrolment_id IS NULL
ON CONFLICT (login_id) WHERE school_key IS NULL
DO NOTHING;

COMMIT;
