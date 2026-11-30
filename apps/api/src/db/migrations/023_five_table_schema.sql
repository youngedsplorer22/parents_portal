-- 023_five_table_schema.sql
-- Target schema for the five-table architecture.
--
-- Creates three new application tables:
--   login_details      — unified identity and auth (parents + all staff roles)
--   onboarding_details — one row per trip enrolment (form, PDF, declaration)
--   school_details     — one row per trip (school, trip config, links, itinerary, docs)
--
-- Does NOT touch, modify or drop any existing table. All 25 existing application
-- tables continue working. Data migration and legacy table cleanup follow in
-- later migrations (024–026). Rollback: drop these three tables.
--
-- DESIGN NOTES
--
-- Sessions / OTPs (login_details)
--   Sessions are stored as a JSONB array inside login_details to stay within the
--   five-table count. GIN indexes make token lookups efficient.
--   The pending OTP (at most one live at a time) is stored in pending_otp.
--   Rate-limiting events (login attempts, trip-link lookups) go to audit_log.
--
-- Legacy forms (onboarding_details)
--   school_key/branch_key/trip_key are nullable. Forms from before trips
--   (enrolment_id IS NULL in onboarding_forms) have no trip address. These
--   legacy rows use NULL keys and are uniquely constrained by login_id alone.
--   A partial unique index covers trip-linked forms; a second covers legacy ones.
--
-- Sales authorization
--   The existing authorization model is deployment-scoped, not per-user:
--   a Sales user may access the ONE trip the portal was deployed for
--   (portal_deployments.trip_id -> school_details.is_deployed = true for
--   that template_key). No per-user assignment is stored.
--   The dropped staff_trip_assignments table (migration 021) confirms this.
--
-- Live location (deferred)
--   live_location is stored as a nullable JSONB column. The stop-on-trip-end
--   trigger from migration 018 is NOT reproduced here because team-lead
--   assignment and live location are deferred features. The column is included
--   so the data model is complete, but no trigger guards it yet. The deferred
--   trigger will be added in a future migration when the feature is reactivated.
--   Production live-location data: 0 rows exist in staging; to be confirmed
--   before data migration in Phase 4.
--
-- Drive folders (school_details)
--   drive_folders JSONB uses the same key format as the existing drive_folders
--   table: "<destination>/<folder_key>" (e.g. "user@gmail.com/trip:abc123").
--   There are no per-registration Drive folders; PDFs are files within the
--   trip folder, referenced by pdf->>'drive_file_id'.
--
-- Slug / key naming
--   school_key = schools.slug, branch_key = schools.branch_slug,
--   trip_key = trips.slug. These are computed once at creation from the name
--   and stored permanently; they never change on a rename.
--   Same pattern and length rules as the existing slug constraints:
--   '^[a-z0-9]+(-[a-z0-9]+)*$', at most 70 characters.


-- ============================================================
-- login_details
-- ============================================================
-- Unified identity and authentication for every user of the system.
-- Parents register through the public portal. Staff (sales, teacher,
-- team_lead) are provisioned by the company only; they can never
-- self-register.
--
-- Sessions are stored as a JSONB array. Each session object:
--   {id, token_hash, access_token_hash, access_expires_at,
--    idle_expires_at, expires_at, revoke_reason, created_at,
--    refresh_tokens: [{id, hash, expires_at, used_at}]}
--
-- The pending OTP (at most one live at a time) is in pending_otp:
--   {id, code_hash, purpose, expires_at, resend_available_at,
--    attempts, max_attempts, verified_at, invalidated_at,
--    request_ip, verification_token_hash}

CREATE TABLE login_details (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    email_normalized text        NOT NULL,
    role             text        NOT NULL,

    -- Identity
    first_name       text        NOT NULL,
    last_name        text        NOT NULL,
    phone            text,                   -- required for parents, optional for staff

    -- Credentials
    -- NULL = OTP-only (new parent or fresh sales account before first password set).
    -- Format: 'scrypt$N$r$p$salt$hash' (base64url segments).
    password_hash    text,

    -- When this account's email was proven via OTP (set at registration/first login).
    -- NULL for staff accounts provisioned before this column existed.
    email_verified_at timestamptz,

    -- Active OTP state (NULL when no OTP in flight).
    -- Replaced atomically when a resend is issued; set to NULL after consumption.
    pending_otp      jsonb,

    -- All sessions for this account (active and recently expired).
    -- Application code prunes expired entries on each sign-in.
    -- Bounded in practice to ~10 concurrent sessions per user.
    sessions         jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Account control
    disabled_at      timestamptz,

    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),

    CONSTRAINT login_details_email_key UNIQUE (email_normalized),

    CONSTRAINT login_details_role_chk
        CHECK (role IN ('parent', 'sales', 'teacher', 'team_lead')),
    CONSTRAINT login_details_email_chk
        CHECK (email_normalized = lower(btrim(email_normalized))
               AND char_length(email_normalized) BETWEEN 3 AND 254
               AND email_normalized ~ '^[^\s@]+@[^\s@]+\.[^\s@]+$'),
    CONSTRAINT login_details_first_name_chk
        CHECK (first_name = btrim(first_name)
               AND char_length(first_name) BETWEEN 1 AND 100
               AND first_name !~ '[[:cntrl:]]'),
    CONSTRAINT login_details_last_name_chk
        CHECK (last_name = btrim(last_name)
               AND char_length(last_name) BETWEEN 1 AND 100
               AND last_name !~ '[[:cntrl:]]'),
    CONSTRAINT login_details_phone_chk
        CHECK (phone IS NULL OR phone ~ '^\+?[0-9\s()-]{8,15}$'),
    CONSTRAINT login_details_password_hash_chk
        CHECK (password_hash IS NULL
               OR password_hash ~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$'),
    CONSTRAINT login_details_pending_otp_chk
        CHECK (pending_otp IS NULL OR jsonb_typeof(pending_otp) = 'object'),
    CONSTRAINT login_details_sessions_chk
        CHECK (jsonb_typeof(sessions) = 'array')
);

-- Role-based queries (e.g. listing all sales accounts)
CREATE INDEX login_details_role_idx ON login_details (role);

-- Fast session and token lookups via GIN.
-- Query: WHERE sessions @> '[{"access_token_hash":"<hex>"}]'
CREATE INDEX login_details_sessions_gin
    ON login_details USING GIN (sessions jsonb_path_ops);


-- ============================================================
-- onboarding_details
-- ============================================================
-- One row per trip enrolment (or one legacy form per parent).
-- Combines: trip_enrolments, onboarding_forms, registration_pdfs.
-- Declaration text is inlined at submission so the exact wording
-- a parent agreed to is permanently co-located with the acceptance.
--
-- LEGACY ROWS: school_key/branch_key/trip_key are nullable.
-- Forms from before trips were introduced have no trip address.
-- Two partial unique indexes enforce the correct uniqueness for
-- each case (see indexes below).
--
-- PDF state is stored in a JSONB column (NULL until a submitted
-- form is first requested):
--   {status, destination, drive_file_id, file_name, size_bytes,
--    sha256, attempts, last_attempt_at, last_error_code,
--    next_retry_at, claimed_at, stored_at}
-- There are no per-registration Drive folders; the PDF file lives
-- inside the trip folder referenced by pdf->>'drive_file_id'.

CREATE TABLE onboarding_details (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    login_id         uuid        NOT NULL REFERENCES login_details (id) ON DELETE RESTRICT,

    -- Trip address. All three are NULL together (legacy) or all NOT NULL (trip-linked).
    -- school_key = schools.slug, branch_key = schools.branch_slug, trip_key = trips.slug.
    school_key       text,
    branch_key       text,
    trip_key         text,

    -- Registration profile (from parent_registrations)
    participant_role text        NOT NULL,   -- student | teacher | team_leader
    -- Free-text school name from the registration form, preserved for legacy accounts
    -- (those with no trip). NULL for trip-linked enrolments (school name comes from
    -- school_details).
    legacy_school_name text,
    -- Non-sensitive hint (last 4 chars) of the trip-link token used to arrive.
    -- NULL for public-page registrations (the retired secret-token links are the
    -- only source; trip_link_lookups recorded none in staging). Preserved for audit.
    trip_link_hint   text,
    registration_ip  inet,
    registered_at    timestamptz NOT NULL DEFAULT now(),

    -- Onboarding form
    tour_type        text        NOT NULL,   -- domestic | international
    payment_mode     text        NOT NULL,   -- none | payment
    status           text        NOT NULL DEFAULT 'draft',  -- draft | submitted
    data             jsonb       NOT NULL DEFAULT '{}'::jsonb,
    current_section  text,                   -- section id string or 'review'; NULL until started
    progress_percent smallint    NOT NULL DEFAULT 0,
    version          integer     NOT NULL DEFAULT 1,

    -- Declaration (all four set together at submission, never on a draft)
    declaration_version     text,            -- e.g. '2026-10-v1'
    declaration_body        text,            -- full text of that version, inlined at submission
    declaration_accepted_at timestamptz,
    signature_name          text,            -- typed name (electronic acknowledgement)

    -- PDF storage state (NULL until a submitted form is first requested).
    -- Updated after submission; the lock trigger explicitly exempts this column.
    pdf              jsonb,

    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    submitted_at     timestamptz,

    -- All three address keys null together or all not null
    CONSTRAINT onboarding_details_keys_all_or_none_chk
        CHECK ((school_key IS NULL) = (branch_key IS NULL)
           AND (school_key IS NULL) = (trip_key IS NULL)),

    -- Slug format: lowercase alphanumeric words separated by hyphens, max 70 chars.
    -- NULL is allowed (legacy rows). Matches existing schools.slug / trips.slug rules.
    CONSTRAINT onboarding_details_school_key_chk
        CHECK (school_key IS NULL
               OR (school_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
                   AND char_length(school_key) <= 70)),
    CONSTRAINT onboarding_details_branch_key_chk
        CHECK (branch_key IS NULL
               OR (branch_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
                   AND char_length(branch_key) <= 70)),
    CONSTRAINT onboarding_details_trip_key_chk
        CHECK (trip_key IS NULL
               OR (trip_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
                   AND char_length(trip_key) <= 70)),

    CONSTRAINT onboarding_details_role_chk
        CHECK (participant_role IN ('student', 'teacher', 'team_leader')),
    CONSTRAINT onboarding_details_tour_chk
        CHECK (tour_type IN ('domestic', 'international')),
    CONSTRAINT onboarding_details_payment_chk
        CHECK (payment_mode IN ('none', 'payment')),
    CONSTRAINT onboarding_details_status_chk
        CHECK (status IN ('draft', 'submitted')),
    CONSTRAINT onboarding_details_data_chk
        CHECK (jsonb_typeof(data) = 'object' AND octet_length(data::text) <= 65536),
    CONSTRAINT onboarding_details_section_chk
        CHECK (current_section IS NULL OR current_section ~ '^[a-z][a-z-]{0,39}$'),
    CONSTRAINT onboarding_details_progress_chk
        CHECK (progress_percent BETWEEN 0 AND 100),
    CONSTRAINT onboarding_details_version_chk
        CHECK (version >= 1),
    -- Submission timestamp iff submitted
    CONSTRAINT onboarding_details_submitted_chk
        CHECK ((status = 'submitted') = (submitted_at IS NOT NULL)),
    -- Submitted forms must be complete
    CONSTRAINT onboarding_details_submitted_complete_chk
        CHECK (status <> 'submitted' OR progress_percent = 100),
    -- Declaration: all four columns together, only on a submitted form
    CONSTRAINT onboarding_details_acknowledgement_chk
        CHECK (
            (declaration_version IS NULL
             AND declaration_body IS NULL
             AND declaration_accepted_at IS NULL
             AND signature_name IS NULL)
            OR (status = 'submitted'
                AND declaration_version IS NOT NULL
                AND declaration_body IS NOT NULL
                AND declaration_accepted_at IS NOT NULL
                AND signature_name IS NOT NULL
                AND signature_name = btrim(signature_name)
                AND char_length(signature_name) BETWEEN 2 AND 150
                AND signature_name !~ '[[:cntrl:]]')
        ),
    CONSTRAINT onboarding_details_pdf_chk
        CHECK (pdf IS NULL OR jsonb_typeof(pdf) = 'object'),
    CONSTRAINT onboarding_details_trip_link_hint_chk
        CHECK (trip_link_hint IS NULL OR trip_link_hint ~ '^[A-Za-z0-9_-]{4}$')
);

-- One enrolment per person per trip (trip-linked rows only)
CREATE UNIQUE INDEX onboarding_details_person_trip_key
    ON onboarding_details (login_id, school_key, branch_key, trip_key)
    WHERE school_key IS NOT NULL;

-- One legacy form per person (pre-trip rows only)
CREATE UNIQUE INDEX onboarding_details_legacy_key
    ON onboarding_details (login_id)
    WHERE school_key IS NULL;

-- All enrolments for a trip (Sales dashboard listing)
CREATE INDEX onboarding_details_trip_idx
    ON onboarding_details (school_key, branch_key, trip_key)
    WHERE school_key IS NOT NULL;

-- PDF background worker: find pending PDFs that need storing
CREATE INDEX onboarding_details_pdf_retry_idx
    ON onboarding_details ((pdf->>'next_retry_at'))
    WHERE pdf IS NOT NULL AND pdf->>'status' <> 'stored';

-- Form data content queries (admin reporting)
CREATE INDEX onboarding_details_data_gin
    ON onboarding_details USING GIN (data jsonb_path_ops);

-- Immutability: form data is frozen once submitted.
-- EXEMPTED columns that may change after submission: pdf, updated_at.
-- All other columns are frozen: any attempt to change them raises an exception.
CREATE FUNCTION onboarding_details_lock_submitted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'onboarding record % is submitted; form data is frozen', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'onboarding_details_locked';
END;
$$;

CREATE TRIGGER onboarding_details_lock_submitted
    BEFORE UPDATE ON onboarding_details
    FOR EACH ROW
    WHEN (OLD.status = 'submitted' AND (
        OLD.login_id              IS DISTINCT FROM NEW.login_id              OR
        OLD.school_key            IS DISTINCT FROM NEW.school_key            OR
        OLD.branch_key            IS DISTINCT FROM NEW.branch_key            OR
        OLD.trip_key              IS DISTINCT FROM NEW.trip_key              OR
        OLD.participant_role      IS DISTINCT FROM NEW.participant_role      OR
        OLD.legacy_school_name    IS DISTINCT FROM NEW.legacy_school_name    OR
        OLD.trip_link_hint        IS DISTINCT FROM NEW.trip_link_hint        OR
        OLD.registration_ip       IS DISTINCT FROM NEW.registration_ip       OR
        OLD.registered_at         IS DISTINCT FROM NEW.registered_at         OR
        OLD.tour_type             IS DISTINCT FROM NEW.tour_type             OR
        OLD.payment_mode          IS DISTINCT FROM NEW.payment_mode          OR
        OLD.status                IS DISTINCT FROM NEW.status                OR
        OLD.data                  IS DISTINCT FROM NEW.data                  OR
        OLD.current_section       IS DISTINCT FROM NEW.current_section       OR
        OLD.progress_percent      IS DISTINCT FROM NEW.progress_percent      OR
        OLD.version               IS DISTINCT FROM NEW.version               OR
        OLD.declaration_version   IS DISTINCT FROM NEW.declaration_version   OR
        OLD.declaration_body      IS DISTINCT FROM NEW.declaration_body      OR
        OLD.declaration_accepted_at IS DISTINCT FROM NEW.declaration_accepted_at OR
        OLD.signature_name        IS DISTINCT FROM NEW.signature_name        OR
        OLD.submitted_at          IS DISTINCT FROM NEW.submitted_at          OR
        OLD.created_at            IS DISTINCT FROM NEW.created_at
    ))
    EXECUTE FUNCTION onboarding_details_lock_submitted();


-- ============================================================
-- school_details
-- ============================================================
-- One row per trip (school + branch + trip slug).
-- Combines: schools, trips, portal_deployments, trip_links,
-- trip_itinerary_items, trip_documents, school_logos,
-- drive_folders (trip-level), and trip_live_locations.
--
-- school_key = schools.slug    (e.g. 'abc-school')
-- branch_key = schools.branch_slug  (e.g. 'main')
-- trip_key   = trips.slug      (e.g. 'jaipur-2027')
--
-- Sales authorization: a Sales user may access the ONE trip whose
-- school_details row has is_deployed = true for their portal's
-- template_key. No per-user assignment is stored (staff_trip_assignments
-- was dropped in migration 021 and was advisory-only).
--
-- access_links JSONB object keyed by token_hash for O(1) lookup:
--   {"<64-char-hex>": {id, hint, label, expires_at, revoked_at,
--                      revoked_by_login_id, created_by_login_id,
--                      created_at}}
-- GIN supports: WHERE access_links ? '<token_hash>'
--
-- itinerary JSONB array sorted by (day_number, position):
--   [{id, day_number, position, title, details,
--     created_by_login_id, updated_by_login_id,
--     created_at, updated_at}]
--
-- documents JSONB array:
--   [{id, document_type, display_name, mime_type, size_bytes,
--     drive_file_id, drive_account, sha256,
--     uploaded_by_login_id, uploaded_at}]
--
-- drive_folders JSONB object using the same key format as the
-- drive_folders table: "<destination>/<folder_key>"
--   e.g. "user@gmail.com/root", "user@gmail.com/trip:abc123"
--   {"<destination>/<folder_key>": "<drive_folder_id>"}
--
-- live_location JSONB (NULL = sharing off):
--   {tracker_login_id, assigned_at, status, started_at,
--    stopped_at, stop_reason, latitude, longitude, accuracy_m,
--    captured_at, received_at, updated_at}
-- NOTE: the stop-on-trip-end trigger from migration 018 is NOT
-- reproduced here (live location is a deferred feature). The
-- column is kept for schema completeness. A future migration will
-- add the trigger when the feature is reactivated.
--
-- School logo bytes are stored as PostgreSQL bytea columns.

CREATE TABLE school_details (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Trip address (globally unique)
    -- Slug rules: '^[a-z0-9]+(-[a-z0-9]+)*$', max 70 chars. Same as schools.slug / trips.slug.
    school_key       text        NOT NULL,
    branch_key       text        NOT NULL DEFAULT 'main',
    trip_key         text        NOT NULL,

    -- School identity
    school_name      text        NOT NULL,
    branch_name      text,                   -- NULL = no branch recorded

    -- Trip details
    trip_title       text        NOT NULL,
    tour_type        text        NOT NULL,   -- domestic | international
    destination      text,
    payment_mode     text        NOT NULL,   -- none | payment
    academic_year    text,

    -- Derived template key (domestic_none | domestic_payment |
    -- international_none | international_payment)
    template_key     text        GENERATED ALWAYS AS (tour_type || '_' || payment_mode) STORED,

    -- Trip lifecycle
    status           text        NOT NULL DEFAULT 'draft',
    opens_at         timestamptz,
    closes_at        timestamptz,
    archived_at      timestamptz,

    -- Staff-controlled public registration flag. A trip's public page accepts
    -- registrations only when this is true AND status = 'active' AND
    -- is_deployed = true AND the school is active. Mirrors trips.public_registration.
    public_registration boolean  NOT NULL DEFAULT false,

    -- Portal deployment: true when this is the actively deployed trip for its
    -- template_key. At most one row per template_key may have is_deployed = true
    -- (enforced by partial unique index below). This is the Sales authorization
    -- gate: a Sales user reaches only the deployed trip for their portal.
    is_deployed      boolean     NOT NULL DEFAULT false,

    -- Trip access links keyed by token_hash (see header comment)
    access_links     jsonb       NOT NULL DEFAULT '{}'::jsonb,

    -- School logo (NULL when no logo uploaded)
    school_logo_data bytea,
    school_logo_type text,                   -- image/png | image/jpeg | image/webp
    school_logo_updated_at timestamptz,

    -- Google Drive folders for this trip (see drive_folders key format above)
    drive_folders    jsonb       NOT NULL DEFAULT '{}'::jsonb,

    -- Itinerary items (see header comment)
    itinerary        jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Trip documents (see header comment)
    documents        jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Live location state (NULL = sharing off or feature not in use)
    live_location    jsonb,

    -- Metadata
    created_by       uuid        REFERENCES login_details (id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),

    -- Constraints
    CONSTRAINT school_details_trip_key_uk
        UNIQUE (school_key, branch_key, trip_key),

    -- Slug format matching schools.slug and trips.slug rules
    CONSTRAINT school_details_school_key_chk
        CHECK (school_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
               AND char_length(school_key) <= 70),
    CONSTRAINT school_details_branch_key_chk
        CHECK (branch_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
               AND char_length(branch_key) <= 70),
    CONSTRAINT school_details_trip_key_chk
        CHECK (trip_key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'
               AND char_length(trip_key) <= 70),

    CONSTRAINT school_details_tour_chk
        CHECK (tour_type IN ('domestic', 'international')),
    CONSTRAINT school_details_payment_chk
        CHECK (payment_mode IN ('none', 'payment')),
    CONSTRAINT school_details_status_chk
        CHECK (status IN ('draft', 'active', 'closed', 'archived')),
    CONSTRAINT school_details_archived_chk
        CHECK ((status = 'archived') = (archived_at IS NOT NULL)),
    CONSTRAINT school_details_window_chk
        CHECK (opens_at IS NULL OR closes_at IS NULL OR closes_at > opens_at),
    CONSTRAINT school_details_school_name_chk
        CHECK (school_name = btrim(school_name)
               AND char_length(school_name) BETWEEN 1 AND 150
               AND school_name !~ '[[:cntrl:]]'),
    CONSTRAINT school_details_trip_title_chk
        CHECK (trip_title = btrim(trip_title)
               AND char_length(trip_title) BETWEEN 1 AND 150
               AND trip_title !~ '[[:cntrl:]]'),
    CONSTRAINT school_details_academic_year_chk
        CHECK (academic_year IS NULL OR academic_year ~ '^[0-9]{4}-[0-9]{2}$'),
    -- Logo: data, type, and updated_at all present together or all absent
    CONSTRAINT school_details_logo_type_chk
        CHECK (school_logo_type IS NULL
               OR school_logo_type IN ('image/png', 'image/jpeg', 'image/webp')),
    CONSTRAINT school_details_logo_triplet_chk
        CHECK ((school_logo_data IS NULL) = (school_logo_type IS NULL)
           AND (school_logo_data IS NULL) = (school_logo_updated_at IS NULL)),
    CONSTRAINT school_details_logo_size_chk
        CHECK (school_logo_data IS NULL
               OR octet_length(school_logo_data) BETWEEN 16 AND 524288),
    CONSTRAINT school_details_access_links_chk
        CHECK (jsonb_typeof(access_links) = 'object'),
    CONSTRAINT school_details_drive_folders_chk
        CHECK (jsonb_typeof(drive_folders) = 'object'),
    CONSTRAINT school_details_itinerary_chk
        CHECK (jsonb_typeof(itinerary) = 'array'),
    CONSTRAINT school_details_documents_chk
        CHECK (jsonb_typeof(documents) = 'array'),
    CONSTRAINT school_details_live_location_chk
        CHECK (live_location IS NULL OR jsonb_typeof(live_location) = 'object')
);

-- At most one deployed trip per template_key (the Sales authorization gate)
CREATE UNIQUE INDEX school_details_deployment_uk
    ON school_details (template_key)
    WHERE is_deployed = true;

-- All trips for a school (listing)
CREATE INDEX school_details_school_idx ON school_details (school_key, branch_key);

-- Fast token_hash lookup: WHERE access_links ? '<64-char-hex>'
CREATE INDEX school_details_access_links_gin
    ON school_details USING GIN (access_links);

-- Itinerary and document content queries
CREATE INDEX school_details_itinerary_gin
    ON school_details USING GIN (itinerary jsonb_path_ops);
CREATE INDEX school_details_documents_gin
    ON school_details USING GIN (documents jsonb_path_ops);

COMMENT ON TABLE login_details IS 'Unified identity and auth for all users (parents + staff). Sessions and OTPs stored as JSONB.';
COMMENT ON TABLE onboarding_details IS 'One row per trip enrolment (or legacy form). Combines enrolment, form data, PDF state and declaration.';
COMMENT ON TABLE school_details IS 'One row per trip. Combines school identity, trip config, portal deployment, access links, itinerary, documents and live location.';
