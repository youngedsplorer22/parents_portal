-- 028_itinerary_fk_to_login_details.sql
-- Migration 026 migrated staff accounts from staff_users to login_details, preserving UUIDs.
-- trip_itinerary_items.created_by and updated_by still reference staff_users.
-- Update them to reference login_details so service code using login_details IDs does not hit FK violations.

BEGIN;

ALTER TABLE trip_itinerary_items
    DROP CONSTRAINT trip_itinerary_items_created_by_fkey;
ALTER TABLE trip_itinerary_items
    DROP CONSTRAINT trip_itinerary_items_updated_by_fkey;

ALTER TABLE trip_itinerary_items
    ADD CONSTRAINT trip_itinerary_items_created_by_fkey
        FOREIGN KEY (created_by) REFERENCES login_details (id) ON DELETE SET NULL;
ALTER TABLE trip_itinerary_items
    ADD CONSTRAINT trip_itinerary_items_updated_by_fkey
        FOREIGN KEY (updated_by) REFERENCES login_details (id) ON DELETE SET NULL;

INSERT INTO schema_migrations (version, description)
VALUES ('028', 'itinerary_fk_to_login_details')
ON CONFLICT (version) DO NOTHING;

COMMIT;
