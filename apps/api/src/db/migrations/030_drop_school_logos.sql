-- Logo data is now stored in school_details (school_logo_data, school_logo_type, school_logo_updated_at).
-- All reads and writes migrated to school_details in application code.
DROP TABLE IF EXISTS school_logos;
