// SQL only. `q` is a pg client or pool; the service decides what is in a transaction.
// Every query is scoped by login_id (= registrationId), which always comes from the session.
import { CURRENT_DECLARATION } from "./declaration.js";
/** The school's logo address words and version (null when the school has no logo). */
export const SCHOOL_LOGO = `s.slug AS school_slug, s.branch_slug AS school_branch_slug,
  (SELECT floor(extract(epoch FROM sd.school_logo_updated_at) * 1000)::bigint FROM school_details sd WHERE sd.school_key = s.slug AND sd.branch_key = COALESCE(s.branch_slug, 'main') AND sd.school_logo_data IS NOT NULL LIMIT 1) AS logo_version`;
const COLUMNS = `id, login_id AS registration_id, school_key, branch_key, trip_key,
                 tour_type, participant_role, status, data, current_section,
                 progress_percent, version, created_at, updated_at, submitted_at,
                 declaration_version, declaration_accepted_at, signature_name`;

/**
 * The person's form for one enrolment (by onboarding_details.id), or (enrolmentId null) their legacy form.
 * A person has at most one form per enrolment.
 */
export async function findForContext(q, registrationId, enrolmentId, { lock = false } = {}) {
  if (enrolmentId !== null && enrolmentId !== undefined) {
    const { rows } = await q.query(
      `SELECT ${COLUMNS} FROM onboarding_details
        WHERE id = $1 AND login_id = $2${lock ? " FOR UPDATE" : ""}`,
      [enrolmentId, registrationId],
    );
    return rows[0] ?? null;
  }
  // Legacy form: no trip address
  const { rows } = await q.query(
    `SELECT ${COLUMNS} FROM onboarding_details
      WHERE login_id = $1 AND school_key IS NULL${lock ? " FOR UPDATE" : ""}`,
    [registrationId],
  );
  return rows[0] ?? null;
}

/** null when this registration already has a form (a concurrent create won). Only used for legacy (no-trip) forms; trip forms already exist from enrollment. */
export async function insertDraft(q, f) {
  const { rows } = await q.query(
    `INSERT INTO onboarding_details (login_id, school_key, branch_key, trip_key, tour_type, participant_role, data, current_section, progress_percent, payment_mode)
     VALUES ($1, NULL, NULL, NULL, $2, $3, $4::jsonb, $5, $6, 'none')
     ON CONFLICT DO NOTHING
     RETURNING ${COLUMNS}`,
    [f.registrationId, f.tourType, f.role, JSON.stringify(f.data), f.currentSection, f.percent],
  );
  return rows[0] ?? null;
}

export async function updateDraft(q, id, f) {
  const { rows } = await q.query(
    `UPDATE onboarding_details
        SET data = $2::jsonb, current_section = $3, progress_percent = $4,
            version = version + 1, updated_at = now()
      WHERE id = $1 AND status = 'draft'
      RETURNING ${COLUMNS}`,
    [id, JSON.stringify(f.data), f.currentSection, f.percent],
  );
  return rows[0] ?? null;
}

export async function markSubmitted(q, id, f) {
  const { rows } = await q.query(
    `UPDATE onboarding_details
        SET status = 'submitted', data = $2::jsonb, progress_percent = 100,
            current_section = 'review', version = version + 1,
            updated_at = now(), submitted_at = now(),
            -- the acknowledgement is recorded with the submission itself, at the server's time
            declaration_version = $3, declaration_body = $5, signature_name = $4, declaration_accepted_at = now()
      WHERE id = $1 AND status = 'draft'
      RETURNING ${COLUMNS}`,
    [id, JSON.stringify(f.data), f.declarationVersion, f.signatureName, findDeclarationText(q, f.declarationVersion)],
  );
  return rows[0] ?? null;
}

export const deleteDraft = (q, id) => q.query("DELETE FROM onboarding_details WHERE id = $1 AND status = 'draft' AND school_key IS NULL", [id]);

/**
 * What the person is currently filling in for: their newest trip enrolment, or (legacy) the form they have
 * with no trip, or null.
 * `enrolment_id` is the onboarding_details.id. School name comes from school_details, so a rename shows up immediately.
 */
export async function findContext(q, registrationId) {
  const current = await q.query(
    `SELECT od.id AS enrolment_id, sd.trip_title AS title, sd.destination, sd.tour_type, sd.academic_year, sd.payment_mode,
            sd.school_name, sd.branch_name AS school_branch,
            sd.school_key AS school_slug, sd.branch_key AS school_branch_slug,
            floor(extract(epoch FROM sd.school_logo_updated_at) * 1000)::bigint AS logo_version,
            sd.school_id, sd.id AS trip_id, sd.trip_key AS trip_slug, sd.status AS trip_status
       FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.login_id = $1 AND od.school_key IS NOT NULL
      ORDER BY (sd.status = 'active') DESC, od.registered_at DESC, od.id DESC LIMIT 1`,
    [registrationId],
  );
  if (current.rows[0]) return current.rows[0];
  // Legacy: check for a no-trip form
  const legacy = await q.query(
    `SELECT NULL::uuid AS enrolment_id, NULL AS title, NULL AS destination, tour_type, NULL AS academic_year, payment_mode,
            legacy_school_name AS school_name, NULL AS school_branch,
            NULL AS school_slug, NULL AS school_branch_slug, NULL AS logo_version,
            NULL::uuid AS school_id, NULL::uuid AS trip_id, NULL AS trip_slug
       FROM onboarding_details
      WHERE login_id = $1 AND school_key IS NULL LIMIT 1`,
    [registrationId],
  );
  return legacy.rows[0] ?? null;
}

/**
 * One specific trip enrolment, ONLY if it belongs to this person. Anyone else's id (or a made-up one) gives null,
 * so a changed URL or request parameter can never reach another parent's registration.
 */
export async function findEnrolmentContext(q, registrationId, enrolmentId) {
  const { rows } = await q.query(
    `SELECT od.id AS enrolment_id, sd.trip_title AS title, sd.destination, sd.tour_type, sd.academic_year, sd.payment_mode,
            sd.school_name, sd.branch_name AS school_branch,
            sd.school_key AS school_slug, sd.branch_key AS school_branch_slug,
            floor(extract(epoch FROM sd.school_logo_updated_at) * 1000)::bigint AS logo_version,
            sd.school_id, sd.id AS trip_id, sd.trip_key AS trip_slug, sd.status AS trip_status
       FROM onboarding_details od
       JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
      WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL`,
    [enrolmentId, registrationId],
  );
  return rows[0] ?? null;
}

/** The person's form that belongs to no enrolment (accounts from before trips), with trip info if any. */
export async function findLegacyContext(q, registrationId) {
  const { rows } = await q.query(
    `SELECT NULL::uuid AS enrolment_id, NULL AS title, NULL AS destination, tour_type, NULL AS academic_year, payment_mode,
            legacy_school_name AS school_name, NULL AS school_branch,
            NULL AS school_slug, NULL AS school_branch_slug, NULL AS logo_version,
            NULL::uuid AS school_id, NULL::uuid AS trip_id, NULL AS trip_slug
       FROM onboarding_details
      WHERE login_id = $1 AND school_key IS NULL LIMIT 1`,
    [registrationId],
  );
  const r = rows[0];
  return r && r.school_name ? r : { enrolment_id: null, legacyWithoutTrip: true };
}

/** For the PDF: the account holder's own details (never the password or anything about sessions). */
export async function findAccount(q, registrationId) {
  const { rows } = await q.query("SELECT first_name, last_name, COALESCE(participant_role, role) AS role, email_normalized, phone FROM login_details WHERE id = $1 AND role = 'parent'", [registrationId]);
  return rows[0] ?? null;
}

/** The exact declaration wording. Text is inlined; declaration_texts table removed. */
export function findDeclarationText(_q, _version) {
  return CURRENT_DECLARATION.text;
}

/** A school's logo image by its address words, or null. */
export async function findSchoolLogo(q, schoolSlug, branchSlug) {
  const { rows } = await q.query(
    "SELECT sd.school_logo_type AS content_type, sd.school_logo_data AS data FROM school_details sd WHERE sd.school_key = $1 AND sd.branch_key = $2 AND sd.school_logo_data IS NOT NULL LIMIT 1",
    [schoolSlug, branchSlug],
  );
  return rows[0] ?? null;
}

/** A form by id (for the background PDF storage, which has no session): its columns and its enrolment, if any. */
export async function findFormById(q, formId) {
  const { rows } = await q.query(`SELECT ${COLUMNS}, id AS enrolment_id FROM onboarding_details WHERE id = $1`, [formId]);
  return rows[0] ?? null;
}
