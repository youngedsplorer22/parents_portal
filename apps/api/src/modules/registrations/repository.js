// SQL only. Takes a pg client so the service controls the transaction.

// The parent never supplies a school. With a trip link the school name comes from the school the
// sales team linked to the trip; without one, the existing NOT NULL column gets this fixed value.
export const UNASSIGNED_SCHOOL = "Unassigned";

/** Primary write: identity goes to login_details. Returns { id, created_at }. */
export async function insertLoginDetails(q, r) {
  const { rows } = await q.query(
    `INSERT INTO login_details (email_normalized, role, first_name, last_name, phone, password_hash, email_verified_at, participant_role)
     VALUES ($1, 'parent', $2, $3, $4, $5, $6, $7)
     RETURNING id, created_at`,
    [r.email, r.firstName, r.lastName, r.phone, r.passwordHash, r.verifiedAt, r.participantRole ?? null],
  );
  return rows[0];
}

