import { SCHOOL_LOGO } from "../onboarding/repository.js";
// SQL only. Takes a pg client so the caller controls the transaction.

/**
 * Enrols a person in a trip. Idempotent: enrolling again in the same trip changes nothing and
 * returns the existing row (`created` tells which happened).
 * tripId = school_details.id; participant_role required for onboarding_details creation.
 */
export async function insertEnrolment(q, { registrationId, tripId, participantRole = "student", ip = null, registeredAt = null }) {
  // Look up trip address from school_details
  const { rows: trip } = await q.query(
    "SELECT school_key, branch_key, trip_key, tour_type, payment_mode FROM school_details WHERE id = $1",
    [tripId],
  );
  if (!trip[0]) return { id: null, created: false };
  const { school_key, branch_key, trip_key, tour_type, payment_mode } = trip[0];
  const { rows } = await q.query(
    `INSERT INTO onboarding_details (login_id, school_key, branch_key, trip_key, participant_role, registration_ip, registered_at, tour_type, payment_mode)
     VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, now()), $8, $9)
     ON CONFLICT (login_id, school_key, branch_key, trip_key) WHERE school_key IS NOT NULL DO NOTHING
     RETURNING id`,
    [registrationId, school_key, branch_key, trip_key, participantRole, ip ?? null, registeredAt ?? null, tour_type, payment_mode],
  );
  if (rows[0]) return { id: rows[0].id, created: true };
  const existing = await q.query(
    "SELECT id FROM onboarding_details WHERE login_id = $1 AND school_key = $2 AND branch_key = $3 AND trip_key = $4",
    [registrationId, school_key, branch_key, trip_key],
  );
  return { id: existing.rows[0]?.id ?? null, created: false };
}

/** The caller's own enrolment in one trip, or null. Read-only. */
export async function findEnrolment(q, registrationId, tripId) {
  const { rows } = await q.query(
    `SELECT od.id FROM onboarding_details od JOIN school_details sd
       ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.login_id = $1 AND sd.id = $2`,
    [registrationId, tripId],
  );
  return rows[0] ?? null;
}

/** A person's trips, newest first, with the state of the form for each. Own rows only, and only trips that are still active:
 *  a closed trip gives its parents no access to anything of it (itinerary, documents, form, PDF), so it is not listed. */
export async function listForRegistration(q, registrationId) {
  const { rows } = await q.query(
    `SELECT od.id, od.registered_at AS created_at, sd.trip_title AS title, sd.destination, sd.tour_type, sd.academic_year, sd.payment_mode,
            sd.school_name AS school_name, sd.branch_name AS school_branch,
            sd.school_key AS school_slug, sd.branch_key AS school_branch_slug,
            floor(extract(epoch FROM sd.school_logo_updated_at) * 1000)::bigint AS logo_version,
            od.status AS form_status, od.progress_percent, od.submitted_at
       FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.login_id = $1 AND od.school_key IS NOT NULL AND sd.status = 'active'
      ORDER BY od.registered_at DESC, od.id DESC`,
    [registrationId],
  );
  return rows;
}

/** The caller's form that belongs to no enrolment (accounts from before trips), if there is one. */
export async function findLegacyForm(q, registrationId) {
  const { rows } = await q.query(
    `SELECT od.status, od.progress_percent, od.submitted_at, od.legacy_school_name AS school_name, NULL AS title
       FROM onboarding_details od
      WHERE od.login_id = $1 AND od.school_key IS NULL`,
    [registrationId],
  );
  return rows[0] ?? null;
}

/**
 * Trip documents of one type for one of the caller's own enrolments, only while the trip is active (closed trip: null) AND the parent's own form is submitted (draft: null). Returns { tripId, documents: rows } or null when the
 * enrolment is not the caller's. The document type is validated by the caller; the tripId is resolved from the enrolment
 * so the client never names a trip directly (cross-trip access is impossible).
 */
export async function listDocumentsForEnrolment(q, registrationId, enrolmentId, type) {
  // Find the trip via onboarding_details, verify ownership
  const { rows: owned } = await q.query(
    `SELECT sd.id AS trip_id, sd.documents FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL AND sd.status = 'active' AND od.status = 'submitted'`,
    [enrolmentId, registrationId],
  );
  if (!owned[0]) return null;
  const docs = (owned[0].documents ?? []).filter((d) => d.document_type === type);
  return { tripId: owned[0].trip_id, documents: docs.map((d) => ({ id: d.id, display_name: d.display_name, mime_type: d.mime_type, size_bytes: d.size_bytes })) };
}

/**
 * Fetches the Drive download info for a specific document that belongs to one of the caller's own enrolments (submitted form only).
 * Both the enrolment ownership AND the document's trip membership are checked in a single join — the client
 * never supplies a tripId, so they cannot swap it for another trip's document.
 */
export async function getDocumentForDownload(q, registrationId, enrolmentId, documentId) {
  const { rows: owned } = await q.query(
    `SELECT sd.documents FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL AND sd.status = 'active' AND od.status = 'submitted'`,
    [enrolmentId, registrationId],
  );
  if (!owned[0]) return null;
  const doc = (owned[0].documents ?? []).find((d) => d.id === documentId);
  if (!doc) return null;
  return { drive_file_id: doc.drive_file_id, mime_type: doc.mime_type, display_name: doc.display_name };
}

/**
 * The itinerary of the trip of ONE of the caller's own enrolments (only once that form is submitted), or null when that enrolment is not the caller's (or does not
 * exist). The trip is found from the enrolment, never from anything the client names, so nobody can read another trip's or
 * another person's itinerary. It is read-only here.
 */
export async function itineraryForEnrolment(q, registrationId, enrolmentId) {
  const { rows: owned } = await q.query(
    `SELECT sd.trip_title AS title, sd.destination, sd.itinerary FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL AND sd.status = 'active' AND od.status = 'submitted'`,
    [enrolmentId, registrationId],
  );
  if (!owned[0]) return null;
  const items = (owned[0].itinerary ?? []).sort((a, b) => a.day_number - b.day_number || a.position - b.position);
  return { trip: { title: owned[0].title, destination: owned[0].destination }, items };
}
