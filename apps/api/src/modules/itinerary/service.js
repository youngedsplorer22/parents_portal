import { withTransaction } from "../../db/transaction.js";
import { forbiddenError } from "../staff/errors.js";
import { recordAudit } from "../staff/audit.js";
import { notFoundError } from "./errors.js";
import { UUID } from "./validation.js";

const itemView = (r) => ({
  id: r.id,
  tripId: r.trip_id,
  dayNumber: r.day_number,
  position: r.position,
  title: r.title,
  details: r.details,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const ITEM_COLUMNS = "id, trip_id, day_number, position, title, details, created_at, updated_at";

/**
 * The itinerary, for Sales. Authorization is decided HERE, from req.staff (set by requireStaff, never from the request).
 * A Sales user may read and write the itinerary of any trip they are explicitly assigned to (school_details.sales_assigned).
 * When a portal template key is in scope (from the x-portal-key header or STAFF_DEPLOYMENT_TEMPLATE_KEY env var), the trip
 * must also be the one deployed for that template (school_details.is_deployed = true for that template_key). A Sales user
 * asking for a trip they are not assigned to, or a trip that is not this portal's deployed trip, gets the same 403, so the
 * answer does not reveal which trips exist. (Trip assignments are developer operations: operations.js.)
 */
export function createItineraryService({ db, deploymentTemplateKey = null }) {
  /**
   * Throws unless `actor` is a Sales user and `tripId` is in a school_details row that lists actor.id in
   * sales_assigned. When portalTemplateKey is set, the row must also be the portal's deployed trip
   * (is_deployed = true AND template_key = portalTemplateKey). Unknown, malformed and unassigned trips
   * all return the same 403.
   */
  async function authorizeTrip(q, actor, tripId, portalTemplateKey = null) {
    if (actor?.role !== "sales" || typeof tripId !== "string" || !UUID.test(tripId)) throw forbiddenError();
    const templateKey = portalTemplateKey ?? deploymentTemplateKey;
    const deploymentClause = templateKey ? "AND sd.is_deployed = true AND sd.template_key = $3" : "";
    const params = templateKey ? [tripId, actor.id, templateKey] : [tripId, actor.id];
    const { rows } = await q.query(
      `SELECT 1
         FROM trips t
         JOIN schools s ON s.id = t.school_id
         JOIN school_details sd
           ON sd.school_key = s.slug
          AND sd.branch_key = COALESCE(s.branch_slug, 'main')
          AND sd.trip_key = t.slug
        WHERE t.id = $1
          AND $2 = ANY(sd.sales_assigned)
          ${deploymentClause}`,
      params,
    );
    if (rows.length === 0) throw forbiddenError();
  }

  async function listTrips(actor, portalTemplateKey = null) {
    if (actor?.role !== "sales") throw forbiddenError();
    const templateKey = portalTemplateKey ?? deploymentTemplateKey;
    const deploymentClause = templateKey ? "AND sd.is_deployed = true AND sd.template_key = $2" : "";
    const params = templateKey ? [actor.id, templateKey] : [actor.id];
    const { rows } = await db.query(
      `SELECT t.id, t.title, t.destination, t.academic_year, t.tour_type, t.status, s.name AS school_name, s.branch AS school_branch,
              (SELECT count(*)::int FROM trip_itinerary_items i WHERE i.trip_id = t.id) AS itinerary_count
         FROM school_details sd
         JOIN schools s ON s.slug = sd.school_key AND COALESCE(s.branch_slug, 'main') = sd.branch_key
         JOIN trips t ON t.school_id = s.id AND t.slug = sd.trip_key
        WHERE $1 = ANY(sd.sales_assigned)
          ${deploymentClause}`,
      params,
    );
    return rows.map((r) => ({
      id: r.id, title: r.title, destination: r.destination, academicYear: r.academic_year, tourType: r.tour_type, status: r.status,
      schoolName: r.school_name, schoolBranch: r.school_branch ?? null, itineraryCount: r.itinerary_count,
    }));
  }

  async function listItems(actor, tripId, portalTemplateKey = null) {
    await authorizeTrip(db, actor, tripId, portalTemplateKey);
    const { rows } = await db.query(`SELECT ${ITEM_COLUMNS} FROM trip_itinerary_items WHERE trip_id = $1 ORDER BY day_number, position, created_at, id`, [tripId]);
    return rows.map(itemView);
  }

  async function addItem(actor, tripId, input, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      const { rows } = await client.query(
        `INSERT INTO trip_itinerary_items (trip_id, day_number, position, title, details, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING ${ITEM_COLUMNS}`,
        [tripId, input.dayNumber, input.position ?? 0, input.title, input.details ?? null, actor.id],
      );
      await recordAudit(client, actor, "itinerary.create", "trip", tripId, { itemId: rows[0].id, day: input.dayNumber });
      return itemView(rows[0]);
    });
  }

  async function updateItem(actor, tripId, itemId, patch, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      if (typeof itemId !== "string" || !UUID.test(itemId)) throw notFoundError();
      // The item must belong to THIS trip: the trip in the URL is what was authorised.
      const { rows: found } = await client.query("SELECT * FROM trip_itinerary_items WHERE id = $1 AND trip_id = $2 FOR UPDATE", [itemId, tripId]);
      if (found.length === 0) throw notFoundError();
      const cur = found[0];
      const next = {
        day: patch.dayNumber ?? cur.day_number,
        pos: patch.position ?? cur.position,
        title: patch.title ?? cur.title,
        details: patch.details !== undefined ? patch.details : cur.details,
      };
      const { rows } = await client.query(
        `UPDATE trip_itinerary_items SET day_number = $2, position = $3, title = $4, details = $5, updated_by = $6, updated_at = clock_timestamp()
          WHERE id = $1 RETURNING ${ITEM_COLUMNS}`,
        [itemId, next.day, next.pos, next.title, next.details, actor.id],
      );
      await recordAudit(client, actor, "itinerary.update", "trip", tripId, { itemId });
      return itemView(rows[0]);
    });
  }

  async function deleteItem(actor, tripId, itemId, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      if (typeof itemId !== "string" || !UUID.test(itemId)) throw notFoundError();
      const { rowCount } = await client.query(
        "DELETE FROM trip_itinerary_items WHERE id = $1 AND trip_id = $2",
        [itemId, tripId],
      );
      if (rowCount === 0) throw notFoundError();
      await recordAudit(client, actor, "itinerary.delete", "trip", tripId, { itemId });
    });
  }

  return { listTrips, listItems, addItem, updateItem, deleteItem };
}
