-- 032_drop_legacy_trip_tables.sql
-- Drop the legacy trip-related tables superseded by the three-table architecture.
-- All application code now reads/writes school_details, onboarding_details, and login_details only.
-- Data in trips/schools has already been migrated by 026_data_migration.sql.
--
-- Drop order respects FK constraints:
--   trip_live_locations → trip_documents → trip_itinerary_items
--   → registration_pdfs → onboarding_forms → trip_enrolments
--   → portal_deployments → trip_links → trip_link_lookups → drive_folders
--   → (trigger + trips)
--
-- Tables NOT touched here: schools, parent_registrations, auth_sessions,
--   staff_users, email_otps, email_verification_tokens, audit_log, school_details,
--   login_details, onboarding_details. Those are in later migrations.

BEGIN;

-- 1. trip_live_locations (FK to trips, trip_enrolments, auth_sessions, staff_users)
DROP TABLE IF EXISTS trip_live_locations;

-- 2. trip_documents (FK to trips, staff_users)
DROP TABLE IF EXISTS trip_documents;

-- 3. trip_itinerary_items (FK to trips, login_details SET NULL)
DROP TABLE IF EXISTS trip_itinerary_items;

-- 4. registration_pdfs (FK to onboarding_forms ON DELETE CASCADE — explicit drop for clarity)
DROP TABLE IF EXISTS registration_pdfs;

-- 5. onboarding_forms (FK to parent_registrations, trip_enrolments)
DROP TABLE IF EXISTS onboarding_forms;

-- 6. trip_enrolments (FK to parent_registrations, trips, trip_links)
DROP TABLE IF EXISTS trip_enrolments;

-- 7. portal_deployments (FK to trips, staff_users)
DROP TABLE IF EXISTS portal_deployments;

-- 8. trip_links (FK to trips, staff_users; trip_enrolments.trip_link_id already gone)
DROP TABLE IF EXISTS trip_links;

-- 9. trip_link_lookups (no FK to trips; pure rate-limit log)
DROP TABLE IF EXISTS trip_link_lookups;

-- 10. drive_folders (no FKs; superseded by school_details.drive_folders JSONB)
DROP TABLE IF EXISTS drive_folders;

-- 11. Drop trigger and function that referenced trip_live_locations
DROP TRIGGER IF EXISTS trips_stop_live_location ON trips;
DROP FUNCTION IF EXISTS trip_live_location_stop_on_trip_end();

-- 12. trips (all dependents dropped above; unique constraint trips_id_trip_key on trip_enrolments gone)
DROP TABLE IF EXISTS trips;

INSERT INTO schema_migrations (version, description)
VALUES ('032', 'drop_legacy_trip_tables')
ON CONFLICT (version) DO NOTHING;

COMMIT;
