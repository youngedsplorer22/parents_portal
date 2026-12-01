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
     RETURNING id, created_at`,
    [r.email, r.firstName, r.lastName, r.phone, r.passwordHash, r.verifiedAt, r.participantRole ?? null],
  );
  return rows[0];
}

