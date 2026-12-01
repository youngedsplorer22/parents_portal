-- Add school_id to school_details so a stable UUID exists per school+branch,
-- enabling code that uses school UUIDs to work without a separate schools table.
-- school_details.id serves as the trip UUID (no separate trip_id needed).
ALTER TABLE school_details ADD COLUMN IF NOT EXISTS school_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS school_details_school_trip_key_idx ON school_details(school_key, branch_key, trip_key);
