-- 025_staff_login_otp.sql
-- Sales staff sign in by email OTP (no stored password). Every login issues a one-time code.
-- Applied by src/db/migrate.js in a single transaction. Depends on 012.
--
-- Adds 'staff_login' as a valid purpose for email_otps and email_verification_tokens.
-- The 'staff_password' purpose (first-time setup / forgot-password) is unchanged and still works.
-- A parent's 'login' code can never be used to open a staff session and vice versa:
-- each purpose is a separate namespace and the sign-in route checks both email and purpose.

ALTER TABLE email_otps DROP CONSTRAINT email_otps_purpose_chk;
ALTER TABLE email_otps
    ADD CONSTRAINT email_otps_purpose_chk
        CHECK (purpose IN ('registration', 'login', 'password_reset', 'staff_password', 'staff_login'));

ALTER TABLE email_verification_tokens DROP CONSTRAINT email_verification_tokens_purpose_chk;
ALTER TABLE email_verification_tokens
    ADD CONSTRAINT email_verification_tokens_purpose_chk
        CHECK (purpose IN ('registration', 'login', 'password_reset', 'staff_password', 'staff_login'));
