// SQL only. Takes a pg client so the caller controls the transaction.
const COLUMNS = `id, txnid, receipt_id, onboarding_id, login_id, trip_id, template_key, amount_minor, currency, provider, payment_mode,
  status, provider_reference, submission, failure_code, created_at, verified_at, receipt_data`;

export async function insertPending(q, t) {
  const { rows } = await q.query(
    `INSERT INTO payment_transactions (txnid, onboarding_id, login_id, trip_id, template_key, amount_minor, provider, payment_mode, status, submission)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'PENDING', $9::jsonb)
     RETURNING ${COLUMNS}`,
    [t.txnid, t.onboardingId, t.loginId, t.tripId, t.templateKey, t.amountMinor, t.provider, t.paymentMode, JSON.stringify(t.submission)],
  );
  return rows[0];
}

export async function findLiveForEnrolment(q, onboardingId, { lock = false } = {}) {
  const { rows } = await q.query(
    `SELECT ${COLUMNS} FROM payment_transactions WHERE onboarding_id = $1 AND status IN ('PENDING', 'MOCK_SUCCESS', 'SUCCESS')${lock ? " FOR UPDATE" : ""}`,
    [onboardingId],
  );
  return rows[0] ?? null;
}

export async function findByTxnid(q, txnid, { lock = false } = {}) {
  const { rows } = await q.query(`SELECT ${COLUMNS} FROM payment_transactions WHERE txnid = $1${lock ? " FOR UPDATE" : ""}`, [txnid]);
  return rows[0] ?? null;
}

/** PENDING -> a success status, once. Returns null when it was not PENDING any more (a repeated confirmation). */
export async function markSuccess(q, id, { status, providerReference, receiptId, receiptData }) {
  const { rows } = await q.query(
    `UPDATE payment_transactions
        SET status = $2, provider_reference = $3, receipt_id = $4, receipt_data = $5::jsonb, verified_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'PENDING'
      RETURNING ${COLUMNS}`,
    [id, status, providerReference ?? null, receiptId, JSON.stringify(receiptData)],
  );
  return rows[0] ?? null;
}

export async function markFailed(q, id, failureCode) {
  const { rows } = await q.query(
    `UPDATE payment_transactions SET status = 'FAILED', failure_code = $2, updated_at = now() WHERE id = $1 AND status = 'PENDING' RETURNING ${COLUMNS}`,
    [id, String(failureCode).slice(0, 60)],
  );
  return rows[0] ?? null;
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

/** The trip a receipt/status request may be read against: ties the transaction to the SAME trip the enrolment is on. */
export async function findOwnedByTxnid(q, loginId, txnid) {
  const { rows } = await q.query(
    `SELECT ${COLUMNS.split(",").map((c) => `pt.${c.trim()}`).join(", ")}
       FROM payment_transactions pt
       JOIN onboarding_details od ON od.id = pt.onboarding_id AND od.login_id = pt.login_id
       JOIN school_details sd ON sd.id = pt.trip_id AND sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE pt.txnid = $1 AND pt.login_id = $2`,
    [txnid, loginId],
  );
  return rows[0] ?? null;
}
