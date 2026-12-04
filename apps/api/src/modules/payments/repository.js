// SQL only. Payment state lives on the registration row itself (onboarding_details.payment_* columns, migration 036): one set of
// columns, the CURRENT attempt; earlier failed attempts are kept in payment_history. Takes a pg client so the caller controls the
// transaction. A payment is returned in the shape the service has always used (`id` and `onboarding_id` are the registration's id;
// `payment_mode` is SIMULATED | LIVE, which is onboarding_details.payment_processing_mode).
export const PENDING_EXPIRY_MINUTES = 30;
export const HISTORY_LIMIT = 20;

const COLUMNS = `id, id AS onboarding_id, login_id,
  payment_txnid AS txnid, payment_receipt_id AS receipt_id, payment_amount_minor AS amount_minor, payment_currency AS currency,
  payment_provider AS provider, payment_processing_mode AS payment_mode, payment_status AS status,
  payment_provider_reference AS provider_reference, payment_submission AS submission, payment_failure_code AS failure_code,
  payment_started_at AS created_at, payment_verified_at AS verified_at, payment_receipt_data AS receipt_data, payment_attempts AS attempts`;

/** A PENDING attempt that never finished (the parent left, a callback never came) stops blocking after this long: marked FAILED. */
export async function expireStale(q, onboardingId) {
  await q.query(
    `UPDATE onboarding_details
        SET payment_status = 'FAILED', payment_failure_code = 'EXPIRED', payment_updated_at = now()
      WHERE id = $1 AND payment_status = 'PENDING' AND payment_updated_at < now() - make_interval(mins => $2)`,
    [onboardingId, PENDING_EXPIRY_MINUTES],
  );
}

/**
 * Starts a new attempt on a DRAFT registration that has no live payment (none yet, or the last one FAILED). A failed attempt is
 * moved into payment_history first. Returns null when the registration is not eligible (already live, or not a draft).
 */
export async function insertPending(q, t) {
  const cur = (
    await q.query(
      `SELECT payment_status, payment_txnid, payment_failure_code, payment_updated_at, payment_history
         FROM onboarding_details WHERE id = $1 AND status = 'draft' FOR UPDATE`,
      [t.onboardingId],
    )
  ).rows[0];
  if (!cur || (cur.payment_status !== null && cur.payment_status !== "FAILED")) return null;
  const history = Array.isArray(cur.payment_history) ? cur.payment_history : [];
  if (cur.payment_status === "FAILED") history.push({ txnid: cur.payment_txnid, failureCode: cur.payment_failure_code, at: cur.payment_updated_at });
  const { rows } = await q.query(
    `UPDATE onboarding_details
        SET payment_txnid = $2, payment_receipt_id = NULL, payment_amount_minor = $3, payment_currency = 'INR',
            payment_provider = $4, payment_processing_mode = $5, payment_status = 'PENDING', payment_provider_reference = NULL,
            payment_verified_at = NULL, payment_failure_code = NULL, payment_receipt_data = NULL, payment_submission = $6::jsonb,
            payment_started_at = now(), payment_updated_at = now(), payment_attempts = payment_attempts + 1, payment_history = $7::jsonb
      WHERE id = $1
      RETURNING ${COLUMNS}`,
    [t.onboardingId, t.txnid, t.amountMinor, t.provider, t.paymentMode, JSON.stringify(t.submission), JSON.stringify(history.slice(-HISTORY_LIMIT))],
  );
  return rows[0] ?? null;
}

export async function findLiveForEnrolment(q, onboardingId, { lock = false } = {}) {
  const { rows } = await q.query(
    `SELECT ${COLUMNS} FROM onboarding_details WHERE id = $1 AND payment_status IN ('PENDING', 'MOCK_SUCCESS', 'SUCCESS')${lock ? " FOR UPDATE" : ""}`,
    [onboardingId],
  );
  return rows[0] ?? null;
}

export async function findByTxnid(q, txnid, { lock = false } = {}) {
  const { rows } = await q.query(`SELECT ${COLUMNS} FROM onboarding_details WHERE payment_txnid = $1${lock ? " FOR UPDATE" : ""}`, [txnid]);
  return rows[0] ?? null;
}

/** PENDING -> a success status, once. Returns null when it was not PENDING any more (a repeated confirmation). `id` = registration id. */
export async function markSuccess(q, id, { status, providerReference, receiptId, receiptData }) {
  const { rows } = await q.query(
    `UPDATE onboarding_details
        SET payment_status = $2, payment_provider_reference = $3, payment_receipt_id = $4, payment_receipt_data = $5::jsonb,
            payment_verified_at = now(), payment_updated_at = now()
      WHERE id = $1 AND payment_status = 'PENDING'
      RETURNING ${COLUMNS}`,
    [id, status, providerReference ?? null, receiptId, JSON.stringify(receiptData)],
  );
  return rows[0] ?? null;
}

export async function markFailed(q, id, failureCode) {
  const { rows } = await q.query(
    `UPDATE onboarding_details SET payment_status = 'FAILED', payment_failure_code = $2, payment_updated_at = now()
      WHERE id = $1 AND payment_status = 'PENDING' RETURNING ${COLUMNS}`,
    [id, String(failureCode).slice(0, 60)],
  );
  return rows[0] ?? null;
}

/** True while an attempt is PENDING and not yet expired: the form's answers must not change underneath it. */
export async function hasLivePending(q, onboardingId) {
  const { rows } = await q.query(
    `SELECT 1 FROM onboarding_details
      WHERE id = $1 AND payment_status = 'PENDING' AND payment_updated_at >= now() - make_interval(mins => $2)`,
    [onboardingId, PENDING_EXPIRY_MINUTES],
  );
  return rows.length > 0;
}

/** The facts a receipt shows, read from the database (never from the client). */
export async function findReceiptFacts(q, onboardingId) {
  const { rows } = await q.query(
    `SELECT od.id AS onboarding_id, od.tour_type, od.submitted_at, sd.trip_title, sd.school_name, sd.branch_name, sd.destination, sd.academic_year,
            ld.first_name, ld.last_name, ld.email_normalized
       FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
       JOIN login_details ld ON ld.id = od.login_id
      WHERE od.id = $1`,
    [onboardingId],
  );
  return rows[0] ?? null;
}

/** The payment of the signed-in parent's own registration, by transaction id (anyone else's is indistinguishable from none). */
export async function findOwnedByTxnid(q, loginId, txnid) {
  const { rows } = await q.query(`SELECT ${COLUMNS} FROM onboarding_details WHERE payment_txnid = $1 AND login_id = $2`, [txnid, loginId]);
  return rows[0] ?? null;
}
