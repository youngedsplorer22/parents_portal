-- Self-reported participant role captured at registration time.
-- Fallback when no onboarding_details row exists (registration without a trip link).
ALTER TABLE login_details ADD COLUMN IF NOT EXISTS participant_role text;
