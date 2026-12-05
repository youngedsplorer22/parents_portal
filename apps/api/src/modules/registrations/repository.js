// SQL only. Takes a pg client so the service controls the transaction.

// The parent never supplies a school. With a trip link the school name comes from the school the
// sales team linked to the trip; without one, the existing NOT NULL column gets this fixed value.
export const UNASSIGNED_SCHOOL = "Unassigned";

/** Primary write: identity goes to login_details. Returns { id, created_at }.
 *  If a stub row (email_verified_at IS NULL, first_name = '-') exists from an OTP send, it is
 *  overwritten with real registration data. If a real account already exists, throws. */
export async function insertLoginDetails(q, r) {
  const { rows } = await q.query(
    `INSERT INTO login_details (email_normalized, role, first_name, last_name, phone, password_hash, email_verified_at, participant_role)
     VALUES ($1, 'parent', $2, $3, $4, $5, $6, $7)
     ON CONFLICT (email_normalized) DO UPDATE
       SET first_name = EXCLUDED.first_name,
           last_name = EXCLUDED.last_name,
           phone = EXCLUDED.phone,
           password_hash = EXCLUDED.password_hash,
           email_verified_at = EXCLUDED.email_verified_at,
           participant_role = EXCLUDED.participant_role,
           updated_at = clock_timestamp()
     WHERE login_details.email_verified_at IS NULL
       AND login_details.role = 'parent'
     RETURNING id, created_at`,
    [r.email, r.firstName, r.lastName, r.phone, r.passwordHash, r.verifiedAt, r.participantRole ?? null],
  );
  return rows[0];
}

/**
 * The existing parent account for an email, when it may be signed in: a verified, enabled login of role 'parent'.
 * Sales, other staff and system rows (and disabled or unverified ones) are never returned, so registration can never
 * sign anyone into, or change, an account that is not a parent's.
 */
export async function findActiveParentByEmail(q, email) {
  const { rows } = await q.query(
    `SELECT id, created_at FROM login_details
      WHERE email_normalized = $1 AND role = 'parent' AND disabled_at IS NULL AND email_verified_at IS NOT NULL`,
    [email],
  );
  return rows[0] ?? null;
}

