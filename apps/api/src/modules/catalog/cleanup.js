// Reviewing and removing schools and trips created for testing. Used by scripts/catalog-cleanup.js only; there is no
// HTTP endpoint for it.
//
// The review is READ ONLY: it lists every school and trip with what depends on it. A trip can be removed only when
// nothing a parent created points at it: no enrolment/form in onboarding_details, and no non-empty access_links or
// itinerary. A school can be removed only when every one of its trips can be (they are removed with it, in the same
// transaction). Anything else is refused, never cascaded.
//
// Removal re-checks everything inside the transaction with the rows locked, so a registration made between the review
// and the removal blocks it. audit_log has no foreign key to schools or trips, so the history of a removed record is
// kept; the removal itself is recorded there too.
import { withTransaction } from "../../db/transaction.js";
import { recordAudit } from "../staff/audit.js";

export class CleanupRefusedError extends Error {
  constructor(message, blockers = []) {
    super(message);
    this.name = "CleanupRefusedError";
    this.blockers = blockers;
  }
}

/** Why a trip can't be removed (empty when it can). */
export function tripBlockers(d) {
  const out = [];
  if (d.enrolments) out.push(`${d.enrolments} trip registration(s)`);
  if (d.links) out.push(`${d.links} non-revoked access link(s)`);
  if (d.itineraryItems) out.push(`${d.itineraryItems} itinerary item(s)`);
  if (d.bound) out.push("it is the trip bound to a portal");
  return out;
}

const tripView = (r) => {
  const dependencies = {
    enrolments: r.enrolments,
    links: r.links,
    itineraryItems: r.itinerary_items,
    bound: r.bound,
    auditEntries: 0,
  };
  const blockers = tripBlockers(dependencies);
  return {
    id: r.id, schoolId: r.school_id, title: r.trip_title, destination: r.destination,
    tourType: r.tour_type, status: r.status,
    publicRegistration: r.public_registration, createdAt: r.created_at,
    dependencies, removable: blockers.length === 0, blockers,
  };
};

const TRIP_DEPENDENCIES = `
  (SELECT count(*)::int FROM onboarding_details od WHERE od.school_key = sd.school_key AND od.branch_key = sd.branch_key AND od.trip_key = sd.trip_key) AS enrolments,
  (SELECT count(*)::int FROM jsonb_each(sd.access_links) AS e(key, val) WHERE e.val->'revoked_at' IS NULL) AS links,
  COALESCE(jsonb_array_length(sd.itinerary), 0) AS itinerary_items,
  sd.is_deployed::int AS bound`;

/** Every school with its trips and what depends on them. Read only. */
export async function reviewCatalog(db) {
  const client = await db.connect();
  try {
    await client.query("BEGIN READ ONLY");
    // Derive schools from school_details grouped by school_id.
    const { rows: schoolRows } = await client.query(
      `SELECT school_id AS id, MIN(school_name) AS name, MIN(branch_name) AS branch,
              'active' AS status, MIN(created_at) AS created_at,
              (SELECT ld.email_normalized FROM login_details ld WHERE ld.id = (SELECT sd3.created_by FROM school_details sd3 WHERE sd3.school_id = sd2.school_id AND sd3.created_by IS NOT NULL LIMIT 1) LIMIT 1) AS created_by,
              (MAX(CASE WHEN sd2.school_logo_data IS NOT NULL THEN 1 ELSE 0 END))::int AS logo,
              0 AS audit_entries
         FROM school_details sd2
        WHERE school_id IS NOT NULL
        GROUP BY school_id
        ORDER BY MIN(created_at), school_id`,
    );
    const { rows: trips } = await client.query(
      `SELECT sd.*, ${TRIP_DEPENDENCIES} FROM school_details sd ORDER BY sd.created_at, sd.id`,
    );
    await client.query("COMMIT");
    const byId = new Map(schoolRows.map((s) => [s.id, { ...s, trips: [] }]));
    for (const t of trips) byId.get(t.school_id)?.trips.push(tripView(t));
    return [...byId.values()].map((s) => {
      const blocked = s.trips.filter((t) => !t.removable);
      return {
        id: s.id, name: s.name, branch: s.branch, status: s.status, createdAt: s.created_at, createdBy: s.created_by,
        hasLogo: s.logo > 0, auditEntries: s.audit_entries, trips: s.trips,
        removable: blocked.length === 0,
        blockers: blocked.map((t) => `trip "${t.title}": ${t.blockers.join("; ")}`),
      };
    });
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Locks the trip and checks it again inside `client`'s transaction; throws CleanupRefusedError if anything depends on it. */
async function assertTripRemovable(client, tripId) {
  const { rows } = await client.query(
    `SELECT sd.*, ${TRIP_DEPENDENCIES} FROM school_details sd WHERE sd.id = $1 FOR UPDATE`,
    [tripId],
  );
  if (!rows[0]) throw new CleanupRefusedError("That trip doesn't exist.");
  // Lock out new enrolments for this trip until we commit (they INSERT into onboarding_details)
  const trip = tripView(rows[0]);
  if (!trip.removable) throw new CleanupRefusedError(`Trip "${trip.title}" has linked data and was not removed.`, trip.blockers);
  return trip;
}

/** Removes one trip that nothing depends on. `actor` is the admin running the cleanup (recorded in the audit log). */
export async function removeTrip(db, actor, tripId) {
  return withTransaction(db, async (client) => {
    const trip = await assertTripRemovable(client, tripId);
    await client.query("DELETE FROM school_details WHERE id = $1", [tripId]);
    await recordAudit(client, actor, "trip.delete", "trip", tripId, { title: trip.title, schoolId: trip.schoolId, reason: "test data cleanup" });
    return trip;
  });
}

/** Removes a school and its trips, only if every one of those trips can be removed. All or nothing. */
export async function removeSchool(db, actor, schoolId) {
  return withTransaction(db, async (client) => {
    // Derive school info from school_details rows.
    const { rows: schoolRows } = await client.query(
      `SELECT school_id AS id, MIN(school_name) AS name, MIN(branch_name) AS branch
         FROM school_details WHERE school_id = $1 GROUP BY school_id`,
      [schoolId],
    );
    if (!schoolRows[0]) throw new CleanupRefusedError("That school doesn't exist.");
    await client.query("SELECT id FROM school_details WHERE school_id = $1 FOR UPDATE", [schoolId]);
    const school = schoolRows[0];
    const { rows: tripRows } = await client.query(
      "SELECT id FROM school_details WHERE school_id = $1 ORDER BY created_at, id",
      [schoolId],
    );
    const blockers = [];
    const removed = [];
    for (const { id } of tripRows) {
      try {
        removed.push(await assertTripRemovable(client, id));
      } catch (err) {
        if (!(err instanceof CleanupRefusedError)) throw err;
        blockers.push(`${err.message} ${err.blockers.join("; ")}`.trim());
      }
    }
    if (blockers.length) throw new CleanupRefusedError(`School "${school.name}" has trips with linked data and was not removed.`, blockers);
    for (const t of removed) {
      await client.query("DELETE FROM school_details WHERE id = $1", [t.id]);
      await recordAudit(client, actor, "trip.delete", "trip", t.id, { title: t.title, schoolId, reason: "test data cleanup" });
    }
    await recordAudit(client, actor, "school.delete", "school", schoolId, { name: school.name, branch: school.branch, trips: removed.length, reason: "test data cleanup" });
    return { school, trips: removed };
  });
}
