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
      `SELECT sd.template_key, sd.id AS trip_id, sd.updated_at AS bound_at,
              sd.trip_title AS title, sd.trip_key AS slug, sd.status,
              sd.school_name, sd.branch_name AS school_branch,
              sd.school_key AS school_slug, sd.branch_key AS branch_slug
         FROM school_details sd WHERE sd.is_deployed = true ORDER BY sd.template_key`,
    );
    return rows.map((r) => ({
      templateKey: r.template_key, tripId: r.trip_id, tripTitle: r.title, tripStatus: r.status,
      schoolName: r.school_name, schoolBranch: r.school_branch ?? null,
      publicPath: `/join/${r.school_slug}/${r.branch_slug}/${r.slug}`, boundAt: r.bound_at,
    }));
  }

  /**
   * Makes `tripId` the one trip the template accepts new registrations for. The trip it replaces is closed and its public
   * page switched off, in the same transaction. Nothing is deleted: that trip, its registrations, enrolments, forms and PDFs stay.
   */
  async function bindDeployment(actor, templateKey, tripId) {
    if (!TEMPLATE_KEYS.includes(templateKey)) throw unknownTemplateError();
    return withTransaction(db, async (client) => {
      // Lock the target trip row
      const { rows } = await client.query(
        "SELECT id, template_key, status, school_id FROM school_details WHERE id = $1 FOR UPDATE",
        [tripId],
      );
      if (!rows[0]) throw notFoundError();
      const trip = rows[0];
      if (trip.template_key !== templateKey) throw templateMismatchError();
      // Schools no longer have a separate table; a trip is blocked only when it is itself archived.
      if (trip.status === "archived") throw tripArchivedError();

      // Find and lock the currently deployed trip for this template (if any)
      const { rows: prev } = await client.query(
        "SELECT id, status FROM school_details WHERE template_key = $1 AND is_deployed = true AND id != $2 FOR UPDATE",
        [templateKey, tripId],
      );
      const previousId = prev[0]?.id ?? null;

      if (previousId) {
        // Close the previously deployed trip and un-deploy it
        await client.query(
          `UPDATE school_details SET is_deployed = false, public_registration = false,
              status = CASE WHEN status = 'active' THEN 'closed' ELSE status END,
              updated_at = clock_timestamp()
            WHERE id = $1`,
          [previousId],
        );
        await recordAudit(client, actor, "trip.status_change", "trip", previousId, {
          from: prev[0].status, to: prev[0].status === "active" ? "closed" : prev[0].status, reason: "portal_rebound",
        });
      }

      // Deploy the new trip
      await client.query(
        "UPDATE school_details SET is_deployed = true, updated_at = clock_timestamp() WHERE id = $1",
        [tripId],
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
      "SELECT id FROM login_details WHERE id = $1 AND role = 'sales' AND disabled_at IS NULL",
      [salesUserId],
    );
    if (!salesRows[0]) throw notFoundError();
    const result = await db.query(
      `UPDATE school_details
          SET sales_assigned = array_append(sales_assigned, $1::uuid), updated_at = clock_timestamp()
         WHERE id = $2
           AND NOT ($1::uuid = ANY(sales_assigned))`,
      [salesUserId, tripId],
    );
    if (result.rowCount === 0) {
      const { rows: check } = await db.query("SELECT 1 FROM school_details WHERE id = $1", [tripId]);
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
      `UPDATE school_details
          SET sales_assigned = array_remove(sales_assigned, $1::uuid), updated_at = clock_timestamp()
         WHERE id = $2
           AND $1::uuid = ANY(sales_assigned)`,
      [salesUserId, tripId],
    );
    if (result.rowCount === 0) {
      const { rows: check } = await db.query("SELECT 1 FROM school_details WHERE id = $1", [tripId]);
      if (!check[0]) throw notFoundError();
      // Not assigned — idempotent
      return;
    }
    await recordAudit(db, actor, "sales.unassign", "trip", tripId, { salesUserId });
  }

  return { listDeployments, bindDeployment, assignSales, unassignSales };
}
