import { withTransaction } from "../../db/transaction.js";
import { recordAudit } from "../staff/audit.js";
import { notFoundError, templateMismatchError, tripArchivedError, unknownTemplateError } from "./errors.js";
import { TEMPLATE_KEYS, UUID } from "./validation.js";

/**
 * Portal bindings and Sales assignment: DEVELOPER operations, run only by the command-line tool (scripts/ops.js).
 * There is no HTTP route for any of it. `actor` is the command's own identity ({ id: null, email: "cli:<user>" }) and is
 * only used to write the audit row.
 */
export function createItineraryOperations({ db }) {
  // ---- portal bindings ----
  async function listDeployments(actor) {
    const { rows } = await db.query(
      `SELECT d.template_key, d.trip_id, d.bound_at, t.title, t.slug, t.status, s.name AS school_name, s.branch AS school_branch, s.slug AS school_slug, s.branch_slug
         FROM portal_deployments d JOIN trips t ON t.id = d.trip_id JOIN schools s ON s.id = t.school_id ORDER BY d.template_key`,
    );
    return rows.map((r) => ({
      templateKey: r.template_key, tripId: r.trip_id, tripTitle: r.title, tripStatus: r.status, schoolName: r.school_name, schoolBranch: r.school_branch ?? null,
      publicPath: `/join/${r.school_slug}/${r.branch_slug}/${r.slug}`, boundAt: r.bound_at,
    }));
  }

  /**
   * Makes `tripId` the one trip the template accepts new registrations for. The trip it replaces is closed and its public
   * page switched off, in the same transaction. Nothing is deleted: that trip, its registrations, enrolments, forms and PDFs stay.
   * Also syncs school_details.is_deployed for both the old and new trip.
   */
  async function bindDeployment(actor, templateKey, tripId) {
    if (!TEMPLATE_KEYS.includes(templateKey)) throw unknownTemplateError();
    return withTransaction(db, async (client) => {
      const { rows } = await client.query(
        `SELECT t.id, t.template_key, t.status, t.slug AS trip_key, s.slug AS school_key, COALESCE(s.branch_slug, 'main') AS branch_key, s.status AS school_status
           FROM trips t JOIN schools s ON s.id = t.school_id WHERE t.id = $1 FOR UPDATE OF t`,
        [tripId],
      );
      if (rows.length === 0) throw notFoundError();
      const trip = rows[0];
      if (trip.template_key !== templateKey) throw templateMismatchError();
      if (trip.status === "archived" || trip.school_status !== "active") throw tripArchivedError();
      const { rows: prev } = await client.query("SELECT trip_id FROM portal_deployments WHERE template_key = $1 FOR UPDATE", [templateKey]);
      const previousId = prev[0]?.trip_id ?? null;
      if (previousId && previousId !== tripId) {
        const { rows: old } = await client.query(
          "SELECT t.status, t.slug AS trip_key, s.slug AS school_key, COALESCE(s.branch_slug, 'main') AS branch_key FROM trips t JOIN schools s ON s.id = t.school_id WHERE t.id = $1 FOR UPDATE OF t",
          [previousId],
        );
        if (old[0]?.status === "active") await client.query("UPDATE trips SET status = 'closed', updated_at = clock_timestamp() WHERE id = $1", [previousId]);
        await client.query("UPDATE trips SET public_registration = false, updated_at = clock_timestamp() WHERE id = $1", [previousId]);
        // Sync old trip in school_details: mark not deployed, close it out
        if (old[0]) {
          await client.query(
            `UPDATE school_details SET is_deployed = false, template_key = NULL, public_registration = false,
                status = CASE WHEN status = 'active' THEN 'closed' ELSE status END,
                updated_at = clock_timestamp()
              WHERE school_key = $1 AND branch_key = $2 AND trip_key = $3`,
            [old[0].school_key, old[0].branch_key, old[0].trip_key],
          );
        }
        await recordAudit(client, actor, "trip.status_change", "trip", previousId, { from: old[0]?.status ?? null, to: old[0]?.status === "active" ? "closed" : (old[0]?.status ?? null), reason: "portal_rebound" });
      }
      await client.query(
        `INSERT INTO portal_deployments (template_key, trip_id, bound_by) VALUES ($1, $2, $3)
         ON CONFLICT (template_key) DO UPDATE SET trip_id = EXCLUDED.trip_id, bound_by = EXCLUDED.bound_by, bound_at = clock_timestamp()`,
        [templateKey, tripId, actor.id],
      );
      // Sync new trip in school_details: mark deployed and record which template owns it
      await client.query(
        `UPDATE school_details SET is_deployed = true, template_key = $4, updated_at = clock_timestamp()
          WHERE school_key = $1 AND branch_key = $2 AND trip_key = $3`,
        [trip.school_key, trip.branch_key, trip.trip_key, templateKey],
      );
      await recordAudit(client, actor, "portal.bind", "trip", tripId, { template: templateKey, previousTripId: previousId });
      return { templateKey, tripId, previousTripId: previousId };
    });
  }

  // ---- Sales assignment ----
  /**
   * Adds a Sales staff user to a trip's sales_assigned list. Idempotent: assigning twice is safe.
   * Verifies the sales user exists and is active; throws notFoundError for unknown trips or users.
   */
  async function assignSales(actor, tripId, salesUserId) {
    if (typeof tripId !== "string" || !UUID.test(tripId)) throw notFoundError();
    if (typeof salesUserId !== "string" || !UUID.test(salesUserId)) throw notFoundError();
    const { rows: salesRows } = await db.query(
      "SELECT id FROM staff_users WHERE id = $1 AND role = 'sales' AND disabled_at IS NULL",
      [salesUserId],
    );
    if (!salesRows[0]) throw notFoundError();
    const result = await db.query(
      `UPDATE school_details sd
          SET sales_assigned = array_append(sales_assigned, $1::uuid), updated_at = clock_timestamp()
         FROM trips t JOIN schools s ON s.id = t.school_id
        WHERE t.id = $2
          AND sd.school_key = s.slug AND sd.branch_key = COALESCE(s.branch_slug, 'main') AND sd.trip_key = t.slug
          AND NOT ($1::uuid = ANY(sd.sales_assigned))`,
      [salesUserId, tripId],
    );
    if (result.rowCount === 0) {
      // Either the trip has no school_details row, or it was already assigned — check which.
      const { rows: check } = await db.query(
        `SELECT 1 FROM school_details sd JOIN trips t ON t.slug = sd.trip_key
            JOIN schools s ON s.id = t.school_id AND s.slug = sd.school_key AND COALESCE(s.branch_slug, 'main') = sd.branch_key
           WHERE t.id = $1`,
        [tripId],
      );
      if (!check[0]) throw notFoundError();
      // Already assigned — idempotent, no audit needed
      return;
    }
    await recordAudit(db, actor, "sales.assign", "trip", tripId, { salesUserId });
  }

  /**
   * Removes a Sales staff user from a trip's sales_assigned list. Idempotent: unassigning twice is safe.
   */
  async function unassignSales(actor, tripId, salesUserId) {
    if (typeof tripId !== "string" || !UUID.test(tripId)) throw notFoundError();
    if (typeof salesUserId !== "string" || !UUID.test(salesUserId)) throw notFoundError();
    const result = await db.query(
      `UPDATE school_details sd
          SET sales_assigned = array_remove(sales_assigned, $1::uuid), updated_at = clock_timestamp()
         FROM trips t JOIN schools s ON s.id = t.school_id
        WHERE t.id = $2
          AND sd.school_key = s.slug AND sd.branch_key = COALESCE(s.branch_slug, 'main') AND sd.trip_key = t.slug
          AND $1::uuid = ANY(sd.sales_assigned)`,
      [salesUserId, tripId],
    );
    if (result.rowCount === 0) {
      const { rows: check } = await db.query(
        `SELECT 1 FROM school_details sd JOIN trips t ON t.slug = sd.trip_key
            JOIN schools s ON s.id = t.school_id AND s.slug = sd.school_key AND COALESCE(s.branch_slug, 'main') = sd.branch_key
           WHERE t.id = $1`,
        [tripId],
      );
      if (!check[0]) throw notFoundError();
      // Not assigned — idempotent
      return;
    }
    await recordAudit(db, actor, "sales.unassign", "trip", tripId, { salesUserId });
  }

  return { listDeployments, bindDeployment, assignSales, unassignSales };
}
