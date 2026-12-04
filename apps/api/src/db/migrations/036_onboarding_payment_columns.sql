-- 036_onboarding_payment_columns.sql
-- Payment state moves onto the registration row itself (onboarding_details), one set of columns per registration: the CURRENT
-- payment attempt. Earlier failed attempts are kept as short entries in payment_history. The separate payment_transactions
-- table from migration 035 is no longer used by the application; it is NOT dropped here (a later migration does that, once this
-- one is applied and the new code is verified). It holds no rows in production.
--
-- Additive only: every new column is nullable (or has a default) and the CHECK constraints all pass for a row with no payment,
-- so existing registrations are untouched. Nothing is rewritten, backfilled or deleted.
--
-- The mock payment is SIMULATED: it can only ever reach MOCK_SUCCESS, never SUCCESS. Only a genuine provider (later PayU) may
-- reach SUCCESS, with payment_processing_mode 'LIVE'. The CHECK constraints enforce this in the database itself.
-- (onboarding_details.payment_mode already means the trip kind, none | payment, hence payment_processing_mode.)
--
-- Rollback: see rollbacks/036_onboarding_payment_columns.down.sql. It is safe only while no payment has been recorded.

ALTER TABLE onboarding_details
    ADD COLUMN payment_txnid              text,
    ADD COLUMN payment_receipt_id         text,
    -- Always taken from server-side configuration, never from the client. Minor units (paise).
    ADD COLUMN payment_amount_minor       bigint,
    ADD COLUMN payment_currency           text,
    ADD COLUMN payment_provider           text,
    ADD COLUMN payment_status             text,
    ADD COLUMN payment_processing_mode    text,
    ADD COLUMN payment_provider_reference text,
    ADD COLUMN payment_verified_at        timestamptz,
    ADD COLUMN payment_failure_code       text,
    -- The receipt exactly as issued; written once, with the success.
    ADD COLUMN payment_receipt_data       jsonb,
    -- What the final submission needs once the payment is verified: { version, declarationVersion, signatureName, enrolmentId }.
    ADD COLUMN payment_submission         jsonb,
    ADD COLUMN payment_started_at         timestamptz,
    ADD COLUMN payment_updated_at         timestamptz,
    -- How many attempts have been started, and the earlier FAILED ones: [{ txnid, failureCode, at }], newest last, at most 20.
    ADD COLUMN payment_attempts           smallint    NOT NULL DEFAULT 0,
    ADD COLUMN payment_history            jsonb       NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE onboarding_details
    ADD CONSTRAINT onboarding_payment_txnid_chk     CHECK (payment_txnid IS NULL OR payment_txnid ~ '^[A-Z0-9]{8,32}$'),
    ADD CONSTRAINT onboarding_payment_amount_chk    CHECK (payment_amount_minor IS NULL OR (payment_amount_minor > 0 AND payment_amount_minor <= 99999999999)),
    ADD CONSTRAINT onboarding_payment_currency_chk  CHECK (payment_currency IS NULL OR payment_currency = 'INR'),
    ADD CONSTRAINT onboarding_payment_provider_chk  CHECK (payment_provider IS NULL OR payment_provider IN ('mock', 'payu')),
    ADD CONSTRAINT onboarding_payment_status_chk    CHECK (payment_status IS NULL OR payment_status IN ('PENDING', 'MOCK_SUCCESS', 'SUCCESS', 'FAILED')),
    ADD CONSTRAINT onboarding_payment_mode_chk      CHECK (payment_processing_mode IS NULL OR payment_processing_mode IN ('SIMULATED', 'LIVE')),
    ADD CONSTRAINT onboarding_payment_attempts_chk  CHECK (payment_attempts >= 0),
    ADD CONSTRAINT onboarding_payment_history_chk   CHECK (jsonb_typeof(payment_history) = 'array'),
    ADD CONSTRAINT onboarding_payment_submission_chk CHECK (payment_submission IS NULL OR jsonb_typeof(payment_submission) = 'object'),
    -- A payment is either absent (all of these empty) or fully described.
    ADD CONSTRAINT onboarding_payment_together_chk CHECK (
        (payment_status IS NULL) = (payment_txnid IS NULL)
        AND (payment_status IS NULL) = (payment_amount_minor IS NULL)
        AND (payment_status IS NULL) = (payment_currency IS NULL)
        AND (payment_status IS NULL) = (payment_provider IS NULL)
        AND (payment_status IS NULL) = (payment_processing_mode IS NULL)
        AND (payment_status IS NULL) = (payment_submission IS NULL)
        AND (payment_status IS NULL) = (payment_started_at IS NULL)
        AND (payment_status IS NULL) = (payment_updated_at IS NULL)
    ),
    -- A mock payment is never a real success and never "live"; a real provider is never "simulated".
    ADD CONSTRAINT onboarding_payment_mock_chk CHECK (
        payment_provider IS NULL
        OR (payment_provider = 'mock' AND payment_processing_mode = 'SIMULATED' AND payment_status <> 'SUCCESS')
        OR (payment_provider <> 'mock' AND payment_processing_mode = 'LIVE' AND payment_status <> 'MOCK_SUCCESS')
    ),
    -- A success carries its receipt and verification time; nothing else does. A failure carries its code; nothing else does.
    ADD CONSTRAINT onboarding_payment_success_chk CHECK (
        CASE WHEN payment_status IN ('MOCK_SUCCESS', 'SUCCESS')
             THEN payment_receipt_id IS NOT NULL AND payment_receipt_data IS NOT NULL AND payment_verified_at IS NOT NULL
             ELSE payment_receipt_id IS NULL AND payment_receipt_data IS NULL AND payment_verified_at IS NULL
        END
    ),
    ADD CONSTRAINT onboarding_payment_failure_chk CHECK (payment_failure_code IS NULL OR payment_status = 'FAILED'),
    -- Paid and submitted go together: a registration is never recorded as paid unless it is submitted (and so locked).
    ADD CONSTRAINT onboarding_payment_submitted_chk CHECK (payment_status IS NULL OR payment_status NOT IN ('MOCK_SUCCESS', 'SUCCESS') OR status = 'submitted');

-- One payment per transaction id and per receipt id, across all registrations.
CREATE UNIQUE INDEX onboarding_details_payment_txnid_key   ON onboarding_details (payment_txnid)     WHERE payment_txnid IS NOT NULL;
CREATE UNIQUE INDEX onboarding_details_payment_receipt_key ON onboarding_details (payment_receipt_id) WHERE payment_receipt_id IS NOT NULL;

-- The state machine for the payment columns:
--   (none) -> PENDING -> MOCK_SUCCESS | SUCCESS | FAILED;   FAILED -> PENDING (a new attempt, attempts + 1)
-- A new attempt starts only on a draft registration. A success never changes again, and its registration row is never deleted.
-- While PENDING the identity, amount, provider and submission details cannot change. Changes to the form's own columns are
-- covered by the existing onboarding_details_lock_submitted trigger and are not touched here.
CREATE FUNCTION onboarding_details_payment_guard() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF OLD.payment_status IN ('MOCK_SUCCESS', 'SUCCESS') THEN
            RAISE EXCEPTION 'a registration with a successful payment is never deleted';
        END IF;
        RETURN OLD;
    END IF;

    IF ROW(NEW.payment_txnid, NEW.payment_receipt_id, NEW.payment_amount_minor, NEW.payment_currency, NEW.payment_provider,
           NEW.payment_status, NEW.payment_processing_mode, NEW.payment_provider_reference, NEW.payment_verified_at,
           NEW.payment_failure_code, NEW.payment_receipt_data, NEW.payment_submission, NEW.payment_started_at,
           NEW.payment_updated_at, NEW.payment_attempts, NEW.payment_history)
       IS NOT DISTINCT FROM
       ROW(OLD.payment_txnid, OLD.payment_receipt_id, OLD.payment_amount_minor, OLD.payment_currency, OLD.payment_provider,
           OLD.payment_status, OLD.payment_processing_mode, OLD.payment_provider_reference, OLD.payment_verified_at,
           OLD.payment_failure_code, OLD.payment_receipt_data, OLD.payment_submission, OLD.payment_started_at,
           OLD.payment_updated_at, OLD.payment_attempts, OLD.payment_history) THEN
        RETURN NEW; -- no payment column changed
    END IF;

    IF OLD.payment_status IN ('MOCK_SUCCESS', 'SUCCESS') THEN
        RAISE EXCEPTION 'a successful payment cannot change';
    ELSIF OLD.payment_status = 'PENDING' THEN
        IF NEW.payment_status IS NULL THEN
            RAISE EXCEPTION 'a pending payment cannot be removed';
        END IF;
        IF NEW.payment_txnid <> OLD.payment_txnid OR NEW.payment_provider <> OLD.payment_provider
           OR NEW.payment_processing_mode <> OLD.payment_processing_mode OR NEW.payment_amount_minor <> OLD.payment_amount_minor
           OR NEW.payment_currency <> OLD.payment_currency OR NEW.payment_submission <> OLD.payment_submission
           OR NEW.payment_started_at <> OLD.payment_started_at OR NEW.payment_attempts <> OLD.payment_attempts
           OR NEW.payment_history <> OLD.payment_history THEN
            RAISE EXCEPTION 'the identity, amount and provider of a pending payment cannot change';
        END IF;
    ELSIF OLD.payment_status = 'FAILED' THEN
        IF NEW.payment_status IS DISTINCT FROM 'PENDING' THEN
            RAISE EXCEPTION 'a failed payment can only be followed by a new pending attempt';
        END IF;
        IF NEW.payment_attempts <> OLD.payment_attempts + 1 THEN
            RAISE EXCEPTION 'a new payment attempt must count as the next attempt';
        END IF;
        IF NEW.status <> 'draft' THEN
            RAISE EXCEPTION 'a payment can only be started on a draft registration';
        END IF;
    ELSE
        IF NEW.payment_status IS DISTINCT FROM 'PENDING' THEN
            RAISE EXCEPTION 'a payment must start as PENDING';
        END IF;
        IF NEW.status <> 'draft' THEN
            RAISE EXCEPTION 'a payment can only be started on a draft registration';
        END IF;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER onboarding_details_payment_guard_trg
    BEFORE UPDATE OR DELETE ON onboarding_details
    FOR EACH ROW EXECUTE FUNCTION onboarding_details_payment_guard();
