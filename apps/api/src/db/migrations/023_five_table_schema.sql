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
-- Design notes:
--   * Sessions and OTPs are stored as JSONB inside login_details to stay within
--     the five-table count. GIN indexes make token lookups efficient.
--   * Rate-limiting events (login attempts, trip-link lookups) are written to
--     audit_log instead of dedicated tables.
--   * Binary school logos are stored as bytea columns (not JSONB) for PostgreSQL
--     efficiency.
--   * Live location state is stored as a JSONB column in school_details; it is
--     overwritten on every update and wiped when sharing stops.
--   * declaration_texts are inlined into onboarding_details (declaration_body)
--     so the declaration is permanently co-located with the acceptance record.


-- ============================================================
-- login_details
-- ============================================================
-- Unified identity and authentication for every user of the system.
-- Parents register through the public portal; staff (sales, teacher,
-- team_lead) are provisioned by the company only.
--
-- Sessions are stored as a JSONB array. Each session object contains:
--   {id, token_hash, access_token_hash, access_expires_at, idle_expires_at,
--    expires_at, revoke_reason, created_at,
--    refresh_tokens: [{id, hash, expires_at, used_at}]}
--
-- The pending OTP (at most one live at a time) is stored in pending_otp:
--   {id, code_hash, purpose, expires_at, resend_available_at, attempts,
--    max_attempts, verified_at, invalidated_at, request_ip,
--    verification_token_hash}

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
-- Query pattern: WHERE sessions @> '[{"access_token_hash":"<hex>"}]'
CREATE INDEX login_details_sessions_gin
    ON login_details USING GIN (sessions jsonb_path_ops);


-- ============================================================
-- onboarding_details
-- ============================================================
-- One row per trip enrolment for a parent (login_details row with
-- role = 'parent').  Combines: trip_enrolments, onboarding_forms,
-- registration_pdfs, and the per-registration drive_folders entry.
-- Declaration text is inlined at submission time so the exact
-- wording a parent agreed to never changes.
--
-- PDF state is stored in a JSONB column:
--   {status, destination, drive_file_id, file_name, size_bytes,
--    sha256, attempts, last_attempt_at, last_error_code,
--    next_retry_at, claimed_at, stored_at}

CREATE TABLE onboarding_details (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    login_id         uuid        NOT NULL REFERENCES login_details (id) ON DELETE RESTRICT,

    -- Trip address: identifies which trip this enrolment belongs to.
    -- Must match a row in school_details (enforced at application level;
    -- no FK here because school_details is in the same migration phase).
    school_key       text        NOT NULL,
    branch_key       text        NOT NULL DEFAULT 'main',
    trip_key         text        NOT NULL,

    -- Registration profile (from parent_registrations)
    participant_role text        NOT NULL,   -- student | teacher | team_leader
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

    -- Declaration (all three set together at submission, never on a draft)
    declaration_version     text,            -- e.g. '2026-10-v1'
    declaration_body        text,            -- full text of that version, inlined at submission
    declaration_accepted_at timestamptz,
    signature_name          text,            -- typed name (electronic acknowledgement)

    -- PDF storage state (NULL until a submitted form is first requested)
    pdf              jsonb,

    -- Google Drive folder id for this registration's PDFs
    drive_folder_id  text,

    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),
    submitted_at     timestamptz,

    -- One enrolment per person per trip
    CONSTRAINT onboarding_details_person_trip_key
        UNIQUE (login_id, school_key, branch_key, trip_key),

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
    -- Declaration: all three columns together, only on a submitted form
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
    CONSTRAINT onboarding_details_school_key_chk
        CHECK (char_length(school_key) BETWEEN 1 AND 100),
    CONSTRAINT onboarding_details_trip_key_chk
        CHECK (char_length(trip_key) BETWEEN 1 AND 100)
);

-- All enrolments for a trip (Sales dashboard listing)
CREATE INDEX onboarding_details_trip_idx
    ON onboarding_details (school_key, branch_key, trip_key);

-- PDF background worker: find pending PDFs that need storing
CREATE INDEX onboarding_details_pdf_retry_idx
    ON onboarding_details ((pdf->>'next_retry_at'))
    WHERE pdf IS NOT NULL AND pdf->>'status' <> 'stored';

-- Form data content queries (admin reporting)
CREATE INDEX onboarding_details_data_gin
    ON onboarding_details USING GIN (data jsonb_path_ops);

-- Immutability: a submitted onboarding record can never be changed
CREATE FUNCTION onboarding_details_lock_submitted() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'onboarding record % is submitted and can no longer be changed', OLD.id
        USING ERRCODE = 'check_violation', CONSTRAINT = 'onboarding_details_locked';
END;
$$;

CREATE TRIGGER onboarding_details_lock_submitted
    BEFORE UPDATE ON onboarding_details
    FOR EACH ROW
    WHEN (OLD.status = 'submitted')
    EXECUTE FUNCTION onboarding_details_lock_submitted();


-- ============================================================
-- school_details
-- ============================================================
-- One row per trip (school + branch + trip slug).
-- Combines: schools, trips, portal_deployments, trip_links,
-- trip_itinerary_items, trip_documents, school_logos, drive_folders
-- (trip-level folders), and trip_live_locations.
--
-- access_links is a JSONB object keyed by token_hash for O(1) lookup:
--   {"<64-char-hex>": {id, hint, label, expires_at, revoked_at,
--                      revoked_by_login_id, created_by_login_id,
--                      created_at}}
-- GIN index supports: WHERE access_links ? '<token_hash>'
--
-- itinerary is a JSONB array sorted by (day_number, position):
--   [{id, day_number, position, title, details,
--     created_by_login_id, updated_by_login_id,
--     created_at, updated_at}]
--
-- documents is a JSONB array:
--   [{id, document_type, display_name, mime_type, size_bytes,
--     drive_file_id, drive_account, sha256, uploaded_by_login_id,
--     uploaded_at}]
--
-- sales_assigned is a JSONB array of login_detail UUIDs (text):
--   ["<uuid>", ...]
-- GIN supports: WHERE sales_assigned @> '"<uuid>"'
--
-- live_location is NULL when sharing is off:
--   {tracker_login_id, assigned_at, status, started_at, stopped_at,
--    stop_reason, latitude, longitude, accuracy_m, captured_at,
--    received_at, updated_at}
--
-- drive_folders is a JSONB object keyed by "<destination>/<folder_key>":
--   {"<key>": "<drive_folder_id>"}
--
-- School logo bytes are stored as PostgreSQL bytea (not JSONB):
-- school_logo_data, school_logo_type, school_logo_updated_at.

CREATE TABLE school_details (
    id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),

    -- Trip address (globally unique identifier for a trip)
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

    -- Portal deployment: true when this trip is the actively deployed
    -- trip for its template_key. At most one row per template_key may
    -- have is_deployed = true (enforced by partial unique index below).
    is_deployed      boolean     NOT NULL DEFAULT false,

    -- Trip access links keyed by token_hash (see header comment)
    access_links     jsonb       NOT NULL DEFAULT '{}'::jsonb,

    -- School logo (NULL when no logo uploaded)
    school_logo_data bytea,
    school_logo_type text,                   -- image/png | image/jpeg | image/webp
    school_logo_updated_at timestamptz,

    -- Google Drive folders: {"<destination>/<folder_key>": "<drive_folder_id>"}
    drive_folders    jsonb       NOT NULL DEFAULT '{}'::jsonb,

    -- Itinerary items (see header comment)
    itinerary        jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Trip documents (see header comment)
    documents        jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Sales staff assigned to this trip (array of login_details UUIDs as text)
    sales_assigned   jsonb       NOT NULL DEFAULT '[]'::jsonb,

    -- Live location state (NULL = sharing off)
    live_location    jsonb,

    -- Metadata
    created_by       uuid        REFERENCES login_details (id) ON DELETE SET NULL,
    created_at       timestamptz NOT NULL DEFAULT now(),
    updated_at       timestamptz NOT NULL DEFAULT now(),

    -- Constraints
    CONSTRAINT school_details_trip_key_uk
        UNIQUE (school_key, branch_key, trip_key),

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
    CONSTRAINT school_details_school_key_chk
        CHECK (char_length(school_key) BETWEEN 1 AND 100),
    CONSTRAINT school_details_trip_key_chk
        CHECK (char_length(trip_key) BETWEEN 1 AND 100),
    CONSTRAINT school_details_academic_year_chk
        CHECK (academic_year IS NULL OR academic_year ~ '^[0-9]{4}-[0-9]{2}$'),
    CONSTRAINT school_details_logo_type_chk
        CHECK (school_logo_type IS NULL
               OR school_logo_type IN ('image/png', 'image/jpeg', 'image/webp')),
    CONSTRAINT school_details_logo_pair_chk
        CHECK ((school_logo_data IS NULL) = (school_logo_type IS NULL)),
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
    CONSTRAINT school_details_sales_assigned_chk
        CHECK (jsonb_typeof(sales_assigned) = 'array'),
    CONSTRAINT school_details_live_location_chk
        CHECK (live_location IS NULL OR jsonb_typeof(live_location) = 'object')
);

-- At most one deployed trip per template_key
CREATE UNIQUE INDEX school_details_deployment_uk
    ON school_details (template_key)
    WHERE is_deployed = true;

-- All trips for a school (listing)
CREATE INDEX school_details_school_idx ON school_details (school_key, branch_key);

-- Fast token_hash lookup: WHERE access_links ? '<64-char-hex>'
CREATE INDEX school_details_access_links_gin
    ON school_details USING GIN (access_links);

-- Sales dashboard: trips a staff member can access
CREATE INDEX school_details_sales_gin
    ON school_details USING GIN (sales_assigned);

-- Itinerary and document content queries
CREATE INDEX school_details_itinerary_gin
    ON school_details USING GIN (itinerary jsonb_path_ops);
CREATE INDEX school_details_documents_gin
    ON school_details USING GIN (documents jsonb_path_ops);

COMMENT ON TABLE login_details IS 'Unified identity and auth for all users (parents + staff). Sessions and OTPs stored as JSONB.';
COMMENT ON TABLE onboarding_details IS 'One row per trip enrolment. Combines enrolment, form, PDF and declaration data.';
COMMENT ON TABLE school_details IS 'One row per trip. Combines school identity, trip config, access links, itinerary, documents and live location.';
