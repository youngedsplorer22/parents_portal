// SQL only. Every function takes a pg client or pool as `q` so the service
// decides what runs inside a transaction. Time is always passed in by the
// caller (never now()) so the service clock is the single source of truth.
//
// OTPs are stored in login_details.pending_otp as a purpose-keyed JSONB object.
// A companion key "$purpose_sends" accumulates all send records for rate-limiting.
// Example: { "login": { id, code_hash, ... }, "login_sends": [{at, ip}, ...] }

/** Serialises all work for one email+purpose until the transaction ends. */
export const lockChallenge = (q, email, purpose) =>
  q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`email-otp:${purpose}:${email}`]);

export async function dbNow(q) {
  const { rows } = await q.query("SELECT clock_timestamp() AS now");
  return rows[0].now;
}

function unpackOtp(raw, is_expired, cooldown_active) {
  if (!raw) return null;
  return {
    id: raw.id,
    code_hash: raw.code_hash,
    expires_at: new Date(raw.expires_at),
    resend_available_at: new Date(raw.resend_available_at),
    attempts: raw.attempts ?? 0,
    max_attempts: raw.max_attempts,
    request_ip: raw.request_ip ?? null,
    verified_at: raw.verified_at ? new Date(raw.verified_at) : null,
    invalidated_at: raw.invalidated_at ? new Date(raw.invalidated_at) : null,
    verification_token_hash: raw.verification_token_hash ?? null,
    verification_token_expires_at: raw.verification_token_expires_at ? new Date(raw.verification_token_expires_at) : null,
    verification_token_consumed_at: raw.verification_token_consumed_at ? new Date(raw.verification_token_consumed_at) : null,
    is_expired: Boolean(is_expired),
    cooldown_active: Boolean(cooldown_active),
  };
}

export async function findActive(q, email, purpose, now) {
  const { rows } = await q.query(
    `SELECT pending_otp->$2 AS otp,
            (pending_otp->$2->>'expires_at')::timestamptz <= $3 AS is_expired,
            (pending_otp->$2->>'resend_available_at')::timestamptz > $3 AS cooldown_active
       FROM login_details
      WHERE email_normalized = $1
        AND pending_otp->$2 IS NOT NULL
        AND pending_otp->$2->>'verified_at' IS NULL
        AND pending_otp->$2->>'invalidated_at' IS NULL
      FOR UPDATE`,
    [email, purpose, now],
  );
  if (!rows[0]) return null;
  return unpackOtp(rows[0].otp, rows[0].is_expired, rows[0].cooldown_active);
}

// Returns the current OTP for this purpose regardless of verified/invalidated state.
// Used to check the resend cooldown when no active OTP exists.
export async function findLatest(q, email, purpose, now) {
  const { rows } = await q.query(
    `SELECT pending_otp->$2 AS otp,
            (pending_otp->$2->>'expires_at')::timestamptz <= $3 AS is_expired,
            (pending_otp->$2->>'resend_available_at')::timestamptz > $3 AS cooldown_active
       FROM login_details
      WHERE email_normalized = $1
        AND pending_otp->$2 IS NOT NULL`,
    [email, purpose, now],
  );
  if (!rows[0]) return null;
  return unpackOtp(rows[0].otp, rows[0].is_expired, rows[0].cooldown_active);
}

export async function insertOtp(q, o) {
  // Ensure a login_details row exists for parent-facing purposes only.
  // Staff accounts must already exist; creating a parent stub for staff_password
  // would pollute the table with ghost rows.
  if (o.purpose !== "staff_password") {
    await q.query(
      `INSERT INTO login_details (email_normalized, role, first_name, last_name)
       VALUES ($1, 'parent', '-', '-')
       ON CONFLICT (email_normalized) DO NOTHING`,
      [o.email],
    );
  }
  const otpJson = JSON.stringify({
    id: o.id,
    code_hash: o.codeHash,
    created_at: o.createdAt,
    expires_at: o.expiresAt,
    resend_available_at: o.resendAvailableAt,
    attempts: 0,
    max_attempts: o.maxAttempts,
    request_ip: o.ip ?? null,
    verified_at: null,
    invalidated_at: null,
    verification_token_hash: null,
    verification_token_expires_at: null,
    verification_token_consumed_at: null,
  });
  const sendRecord = JSON.stringify([{ at: o.createdAt, ip: o.ip ?? null }]);
  const sendsKey = `${o.purpose}_sends`;
  await q.query(
    `UPDATE login_details
        SET pending_otp = COALESCE(pending_otp, '{}')
                       || jsonb_build_object($2::text, $3::jsonb,
                                            $4::text, COALESCE(pending_otp->$4, '[]'::jsonb) || $5::jsonb),
            updated_at = clock_timestamp()
      WHERE email_normalized = $1`,
    [o.email, o.purpose, otpJson, sendsKey, sendRecord],
  );
}

export const invalidate = (q, email, purpose, at) =>
  q.query(
    `UPDATE login_details
        SET pending_otp = jsonb_set(
              COALESCE(pending_otp, '{}'),
              ARRAY[$2::text],
              (pending_otp->$2) || jsonb_build_object('invalidated_at', $3::text)
            ),
            updated_at = clock_timestamp()
      WHERE email_normalized = $1
        AND pending_otp->$2 IS NOT NULL
        AND pending_otp->$2->>'invalidated_at' IS NULL`,
    [email, purpose, at],
  );

export async function incrementAttempts(q, email, purpose) {
  const { rows } = await q.query(
    `UPDATE login_details
        SET pending_otp = jsonb_set(
              COALESCE(pending_otp, '{}'),
              ARRAY[$2::text],
              (pending_otp->$2) || jsonb_build_object('attempts', COALESCE((pending_otp->$2->>'attempts')::int, 0) + 1)
            ),
            updated_at = clock_timestamp()
      WHERE email_normalized = $1
     RETURNING (pending_otp->$2->>'attempts')::int AS attempts`,
    [email, purpose],
  );
  return rows[0].attempts;
}

export const markVerified = (q, email, purpose, at) =>
  q.query(
    `UPDATE login_details
        SET pending_otp = jsonb_set(
              COALESCE(pending_otp, '{}'),
              ARRAY[$2::text],
              (pending_otp->$2) || jsonb_build_object('verified_at', $3::text)
            ),
            updated_at = clock_timestamp()
      WHERE email_normalized = $1`,
    [email, purpose, at],
  );

export async function sendWindowByEmail(q, email, purpose, since) {
  const sendsKey = `${purpose}_sends`;
  const { rows } = await q.query(
    `SELECT COUNT(*)::int AS count, MIN((s->>'at')::timestamptz) AS oldest
       FROM login_details, jsonb_array_elements(COALESCE(pending_otp->$2, '[]'::jsonb)) s
      WHERE email_normalized = $1
        AND (s->>'at')::timestamptz > $3`,
    [email, sendsKey, since],
  );
  return rows[0];
}

// Full table scan: no IP index, but preserves the security property exactly.
export async function sendWindowByIp(q, ip, since) {
  const { rows } = await q.query(
    `SELECT COUNT(*)::int AS count, MIN((s->>'at')::timestamptz) AS oldest
       FROM login_details ld
       CROSS JOIN LATERAL (
         SELECT s.value AS s
           FROM jsonb_each(COALESCE(ld.pending_otp, '{}')) AS e(key, value),
                jsonb_array_elements(value) AS s
          WHERE e.key LIKE '%_sends'
       ) AS sends(s)
      WHERE sends.s->>'ip' = $1
        AND (sends.s->>'at')::timestamptz > $2`,
    [ip, since],
  );
  return rows[0];
}

// Removes OTP entries created before `before`. Sends arrays are retained to keep
// rate-limit history intact within the sliding window.
export const purgeCreatedBefore = (q, before) =>
  q.query(
    `UPDATE login_details
        SET pending_otp = (
          SELECT COALESCE(jsonb_object_agg(key, value), '{}'::jsonb)
            FROM jsonb_each(COALESCE(pending_otp, '{}'))
           WHERE key LIKE '%_sends'
              OR (value->>'created_at')::timestamptz >= $1
        ),
        updated_at = clock_timestamp()
      WHERE pending_otp IS NOT NULL
        AND EXISTS (
          SELECT 1 FROM jsonb_each(COALESCE(pending_otp, '{}'))
           WHERE key NOT LIKE '%_sends'
             AND (value->>'created_at')::timestamptz < $1
        )`,
    [before],
  );

// Stores the single-use verification token inside the OTP entry.
export const setVerificationToken = (q, { email, purpose, tokenHash, expiresAt }) =>
  q.query(
    `UPDATE login_details
        SET pending_otp = jsonb_set(
              COALESCE(pending_otp, '{}'),
              ARRAY[$2::text],
              COALESCE(pending_otp->$2, '{}') || jsonb_build_object(
                'verification_token_hash', $3::text,
                'verification_token_expires_at', $4::text,
                'verification_token_consumed_at', null
              )
            ),
            updated_at = clock_timestamp()
      WHERE email_normalized = $1`,
    [email, purpose, tokenHash, expiresAt],
  );

// Atomic single-use: flips verification_token_consumed_at exactly once.
// Returns { id, verifiedAt } or null.
export async function consumeToken(q, { tokenHash, email, purpose, now }) {
  const { rows } = await q.query(
    `UPDATE login_details
        SET pending_otp = jsonb_set(
              COALESCE(pending_otp, '{}'),
              ARRAY[$3::text],
              (pending_otp->$3) || jsonb_build_object('verification_token_consumed_at', $4::text)
            ),
            updated_at = clock_timestamp()
      WHERE email_normalized = $2
        AND pending_otp->$3->>'verification_token_hash' = $1
        AND pending_otp->$3->>'verification_token_consumed_at' IS NULL
        AND (pending_otp->$3->>'verification_token_expires_at')::timestamptz > $4
     RETURNING pending_otp->$3->>'id' AS id,
               (pending_otp->$3->>'verified_at')::timestamptz AS verified_at`,
    [tokenHash, email, purpose, now],
  );
  return rows[0] ? { id: rows[0].id, verifiedAt: rows[0].verified_at } : null;
}
