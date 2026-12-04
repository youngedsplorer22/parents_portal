-- Rollback for migration 036: remove the payment columns from onboarding_details.
-- WARNING: this deletes any payment data stored on registrations (attempts, receipts). Safe only while none has been recorded.
-- After running it, the runner's history still lists 036 as applied; remove that entry as well before re-running 036.

DROP TRIGGER onboarding_details_payment_guard_trg ON onboarding_details;
DROP FUNCTION onboarding_details_payment_guard();
DROP INDEX onboarding_details_payment_txnid_key;
DROP INDEX onboarding_details_payment_receipt_key;
ALTER TABLE onboarding_details
    DROP CONSTRAINT onboarding_payment_txnid_chk, DROP CONSTRAINT onboarding_payment_amount_chk, DROP CONSTRAINT onboarding_payment_currency_chk,
    DROP CONSTRAINT onboarding_payment_provider_chk, DROP CONSTRAINT onboarding_payment_status_chk, DROP CONSTRAINT onboarding_payment_mode_chk,
    DROP CONSTRAINT onboarding_payment_attempts_chk, DROP CONSTRAINT onboarding_payment_history_chk, DROP CONSTRAINT onboarding_payment_submission_chk,
    DROP CONSTRAINT onboarding_payment_together_chk, DROP CONSTRAINT onboarding_payment_mock_chk, DROP CONSTRAINT onboarding_payment_success_chk,
    DROP CONSTRAINT onboarding_payment_failure_chk, DROP CONSTRAINT onboarding_payment_submitted_chk;
ALTER TABLE onboarding_details
    DROP COLUMN payment_txnid, DROP COLUMN payment_receipt_id, DROP COLUMN payment_amount_minor, DROP COLUMN payment_currency,
    DROP COLUMN payment_provider, DROP COLUMN payment_status, DROP COLUMN payment_processing_mode, DROP COLUMN payment_provider_reference,
    DROP COLUMN payment_verified_at, DROP COLUMN payment_failure_code, DROP COLUMN payment_receipt_data, DROP COLUMN payment_submission,
    DROP COLUMN payment_started_at, DROP COLUMN payment_updated_at, DROP COLUMN payment_attempts, DROP COLUMN payment_history;
