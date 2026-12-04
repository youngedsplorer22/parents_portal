-- 035_payment_transactions.sql
-- One row per payment attempt for a paid trip enrolment. Kept apart from onboarding_details so registration data never
-- carries payment state, and a registration being "submitted" never means "paid".
--
-- Mock payments (provider 'mock') are SIMULATED: they can only ever reach status MOCK_SUCCESS, never SUCCESS, and carry
-- payment_mode 'SIMULATED'. Only a genuine provider (later PayU) may reach SUCCESS, with payment_mode 'LIVE'. The CHECK
-- constraints below enforce that in the database itself.
--
-- A trigger makes finished rows immutable (a PENDING row may move once to a final status; nothing else ever changes), and
-- the partial unique index allows at most ONE live attempt (PENDING, MOCK_SUCCESS or SUCCESS) per enrolment, so a double
-- click, a retry or a repeated callback can never create or charge twice. A FAILED attempt does not block a new one.
--
-- Rollback: DROP TABLE payment_transactions; DROP FUNCTION payment_transactions_guard();

CREATE TABLE payment_transactions (
    id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    txnid              text        NOT NULL,
    receipt_id         text,
    onboarding_id      uuid        NOT NULL REFERENCES onboarding_details (id) ON DELETE RESTRICT,
    login_id           uuid        NOT NULL REFERENCES login_details (id) ON DELETE RESTRICT,
    trip_id            uuid        NOT NULL REFERENCES school_details (id) ON DELETE RESTRICT,
    template_key       text        NOT NULL,
    -- Always taken from server-side configuration, never from the client. Minor units (paise).
    amount_minor       bigint      NOT NULL,
    currency           text        NOT NULL DEFAULT 'INR',
    provider           text        NOT NULL,
    payment_mode       text        NOT NULL,
    status             text        NOT NULL,
    provider_reference text,
    -- What the final submission needs once payment is verified: { version, declarationVersion, signatureName }.
    submission         jsonb       NOT NULL,
    failure_code       text,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now(),
    verified_at        timestamptz,
    -- The receipt exactly as issued; written once, with the success.
    receipt_data       jsonb,

    CONSTRAINT payment_transactions_txnid_key UNIQUE (txnid),
    CONSTRAINT payment_transactions_receipt_key UNIQUE (receipt_id),
    CONSTRAINT payment_transactions_txnid_chk CHECK (txnid ~ '^[A-Z0-9]{8,32}$'),
    CONSTRAINT payment_transactions_amount_chk CHECK (amount_minor > 0 AND amount_minor <= 99999999999),
    CONSTRAINT payment_transactions_currency_chk CHECK (currency = 'INR'),
    CONSTRAINT payment_transactions_provider_chk CHECK (provider IN ('mock', 'payu')),
    CONSTRAINT payment_transactions_status_chk CHECK (status IN ('PENDING', 'MOCK_SUCCESS', 'SUCCESS', 'FAILED')),
    CONSTRAINT payment_transactions_mode_chk CHECK (payment_mode IN ('SIMULATED', 'LIVE')),
    -- A mock payment is never a real success and never "live"; a real provider is never "simulated".
    CONSTRAINT payment_transactions_mock_chk CHECK (
        (provider = 'mock' AND payment_mode = 'SIMULATED' AND status <> 'SUCCESS')
        OR (provider <> 'mock' AND payment_mode = 'LIVE' AND status <> 'MOCK_SUCCESS')
    ),
    -- A success always carries its receipt and the time it was verified.
    CONSTRAINT payment_transactions_success_chk CHECK (
        status NOT IN ('MOCK_SUCCESS', 'SUCCESS')
        OR (receipt_id IS NOT NULL AND receipt_data IS NOT NULL AND verified_at IS NOT NULL)
    ),
    CONSTRAINT payment_transactions_submission_chk CHECK (jsonb_typeof(submission) = 'object')
);

CREATE UNIQUE INDEX payment_transactions_one_live_per_enrolment
    ON payment_transactions (onboarding_id)
    WHERE status IN ('PENDING', 'MOCK_SUCCESS', 'SUCCESS');

CREATE INDEX payment_transactions_login_idx ON payment_transactions (login_id, created_at DESC);

CREATE FUNCTION payment_transactions_guard() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'payment_transactions rows are never deleted';
    END IF;
    IF OLD.status <> 'PENDING' THEN
        RAISE EXCEPTION 'a finished payment transaction cannot change';
    END IF;
    IF NEW.txnid <> OLD.txnid OR NEW.onboarding_id <> OLD.onboarding_id OR NEW.login_id <> OLD.login_id
       OR NEW.trip_id <> OLD.trip_id OR NEW.template_key <> OLD.template_key OR NEW.amount_minor <> OLD.amount_minor
       OR NEW.currency <> OLD.currency OR NEW.provider <> OLD.provider OR NEW.payment_mode <> OLD.payment_mode
       OR NEW.submission <> OLD.submission OR NEW.created_at <> OLD.created_at THEN
        RAISE EXCEPTION 'the identity, amount and provider of a payment transaction cannot change';
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER payment_transactions_guard_trg
    BEFORE UPDATE OR DELETE ON payment_transactions
    FOR EACH ROW EXECUTE FUNCTION payment_transactions_guard();
