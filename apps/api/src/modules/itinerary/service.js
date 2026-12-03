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

/** Map a JSONB itinerary array element to the same shape as itemView. */
const itemFromJsonb = (item, tripId) => ({
  id: item.id,
  tripId,
  dayNumber: item.day_number,
  position: item.position,
  title: item.title,
  details: item.details ?? null,
  createdAt: item.created_at,
  updatedAt: item.updated_at,
});

/**
 * The itinerary, for Sales. Authorization is decided HERE, from req.staff (set by requireStaff, never from the request).
 * On a public portal (a verified portal key from the portal's own web server) any signed-in Sales user may read and write the
 * itinerary of the ONE trip bound to that portal (is_deployed for that template AND status active), and of no other trip. A bound
 * trip that is draft or closed is out of reach on every path; an assigned trip that is not bound to any portal keeps its old access. With no verified portal
 * (a direct API call) a Sales user may use only trips explicitly assigned to them (school_details.sales_assigned).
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
    if (portalTemplateKey) {
      const { rows } = await q.query(
        "SELECT 1 FROM school_details sd WHERE sd.id = $1 AND sd.is_deployed = true AND sd.status = 'active' AND sd.template_key = $2",
        [tripId, portalTemplateKey],
      );
      if (rows.length === 0) throw forbiddenError();
      return;
    }
    const templateKey = deploymentTemplateKey;
    const deploymentClause = templateKey ? "AND sd.is_deployed = true AND sd.template_key = $3" : "";
    const params = templateKey ? [tripId, actor.id, templateKey] : [tripId, actor.id];
    const { rows } = await q.query(
      `SELECT 1 FROM school_details sd
        WHERE sd.id = $1
          AND $2 = ANY(sd.sales_assigned)
          AND (sd.is_deployed = false OR sd.status = 'active')
          ${deploymentClause}`,
      params,
    );
    if (rows.length === 0) throw forbiddenError();
  }

  async function listTrips(actor, portalTemplateKey = null) {
    if (actor?.role !== "sales") throw forbiddenError();
    const templateKey = deploymentTemplateKey;
    // On a verified portal: the one trip bound to it, for any signed-in Sales user. Otherwise: assigned trips only.
    const scope = portalTemplateKey
      ? { where: "sd.is_deployed = true AND sd.status = 'active' AND sd.template_key = $1", params: [portalTemplateKey] }
      : templateKey
        ? { where: "$1 = ANY(sd.sales_assigned) AND sd.is_deployed = true AND sd.status = 'active' AND sd.template_key = $2", params: [actor.id, templateKey] }
        : { where: "$1 = ANY(sd.sales_assigned) AND (sd.is_deployed = false OR sd.status = 'active')", params: [actor.id] };
    const { rows } = await db.query(
      `SELECT sd.id, sd.trip_title AS title, sd.destination, sd.academic_year, sd.tour_type, sd.status,
              sd.school_name, sd.branch_name AS school_branch,
              jsonb_array_length(sd.itinerary) AS itinerary_count
         FROM school_details sd
        WHERE ${scope.where}`,
      scope.params,
    );
    return rows.map((r) => ({
      id: r.id, title: r.title, destination: r.destination, academicYear: r.academic_year, tourType: r.tour_type, status: r.status,
      schoolName: r.school_name, schoolBranch: r.school_branch ?? null, itineraryCount: r.itinerary_count,
    }));
  }

  async function listItems(actor, tripId, portalTemplateKey = null) {
    await authorizeTrip(db, actor, tripId, portalTemplateKey);
    const { rows } = await db.query(
      "SELECT itinerary FROM school_details WHERE id = $1",
      [tripId],
    );
    if (!rows[0]) return [];
    const items = rows[0].itinerary ?? [];
    return items
      .sort((a, b) => a.day_number - b.day_number || a.position - b.position)
      .map((item) => itemFromJsonb(item, tripId));
  }

  async function addItem(actor, tripId, input, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      const newItem = {
        id: null, // set by DB function below
        day_number: input.dayNumber,
        position: input.position ?? 0,
        title: input.title,
        details: input.details ?? null,
        created_by_login_id: actor.id,
        updated_by_login_id: actor.id,
        created_at: null,
        updated_at: null,
      };
      // Build the new item as JSONB with server-generated UUID and timestamps
      const { rows } = await client.query(
        `UPDATE school_details
            SET itinerary = itinerary || jsonb_build_array(
              jsonb_build_object(
                'id',                   gen_random_uuid(),
                'day_number',           $2::int,
                'position',             $3::int,
                'title',                $4::text,
                'details',              $5::text,
                'created_by_login_id',  $6::text,
                'updated_by_login_id',  $6::text,
                'created_at',           clock_timestamp(),
                'updated_at',           clock_timestamp()
              )
            ),
            updated_at = clock_timestamp()
          WHERE id = $1
          RETURNING itinerary`,
        [tripId, input.dayNumber, input.position ?? 0, input.title, input.details ?? null, actor.id],
      );
      if (!rows[0]) throw notFoundError();
      // The new item is the last element of the returned itinerary array
      const items = rows[0].itinerary;
      const added = items[items.length - 1];
      await recordAudit(client, actor, "itinerary.create", "trip", tripId, { itemId: added.id, day: input.dayNumber });
      return itemFromJsonb(added, tripId);
    });
  }

  async function updateItem(actor, tripId, itemId, patch, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      if (typeof itemId !== "string" || !UUID.test(itemId)) throw notFoundError();
      // Update the matching item in the JSONB array; fail if not found
      const { rows } = await client.query(
        `UPDATE school_details
            SET itinerary = (
              SELECT jsonb_agg(
                CASE WHEN (item->>'id') = $2
                THEN item
                  || jsonb_strip_nulls(jsonb_build_object(
                       'day_number',          $3::int,
                       'position',            $4::int,
                       'title',               $5::text,
                       'updated_by_login_id', $7::text,
                       'updated_at',          clock_timestamp()
                     ))
                  -- details may be cleared (set to null), so it is applied on its own, only when the request names it
                  || CASE WHEN $8::boolean THEN jsonb_build_object('details', $6::text) ELSE '{}'::jsonb END
                ELSE item
                END
              )
              FROM jsonb_array_elements(itinerary) AS item
            ),
            updated_at = clock_timestamp()
          WHERE id = $1
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(itinerary) AS item WHERE (item->>'id') = $2)
          RETURNING itinerary`,
        [tripId, itemId,
         patch.dayNumber ?? null, patch.position ?? null,
         patch.title ?? null, patch.details !== undefined ? (patch.details ?? null) : null,
         actor.id, patch.details !== undefined],
      );
      if (!rows[0]) throw notFoundError();
      const updated = (rows[0].itinerary ?? []).find((item) => item.id === itemId);
      if (!updated) throw notFoundError();
      await recordAudit(client, actor, "itinerary.update", "trip", tripId, { itemId });
      return itemFromJsonb(updated, tripId);
    });
  }

  async function deleteItem(actor, tripId, itemId, portalTemplateKey = null) {
    return withTransaction(db, async (client) => {
      await authorizeTrip(client, actor, tripId, portalTemplateKey);
      if (typeof itemId !== "string" || !UUID.test(itemId)) throw notFoundError();
      const { rows } = await client.query(
        `UPDATE school_details
            SET itinerary = (
              SELECT COALESCE(jsonb_agg(item), '[]'::jsonb)
              FROM jsonb_array_elements(itinerary) AS item
              WHERE (item->>'id') != $2
            ),
            updated_at = clock_timestamp()
          WHERE id = $1
            AND EXISTS (SELECT 1 FROM jsonb_array_elements(itinerary) AS item WHERE (item->>'id') = $2)
          RETURNING id`,
        [tripId, itemId],
      );
      if (rows.length === 0) throw notFoundError();
      await recordAudit(client, actor, "itinerary.delete", "trip", tripId, { itemId });
    });
  }

  return { listTrips, listItems, addItem, updateItem, deleteItem };
}
