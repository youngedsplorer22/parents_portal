import { randomUUID } from "node:crypto";
import { withTransaction } from "../../db/transaction.js";
import { recordAudit } from "../staff/audit.js";
import { forbiddenError } from "../staff/errors.js";
import {
  invalidTransitionError,
  logoInvalidError,
  lookupRateLimitedError,
  notFoundError,
  publicTripNotFoundError,
  schoolExistsError,
  tripLockedError,
  tripNotOpenError,
} from "./errors.js";
import { LOGO_MAX_BYTES, logoUrl, sniffImageType } from "./logo.js";
import { missingLinkHosts, publicUrlFor } from "./public-url.js";
import { slugify } from "./slug.js";
import { SLUG, normalizeSchoolName } from "./validation.js";

const UNIQUE_VIOLATION = "23505";
/** The public page of a trip: /join/<school>/<branch>/<trip>. */
export const publicPath = (r) => `/join/${r.school_key}/${r.branch_key}/${r.trip_key}`;

/**
 * What a staff role may do to a trip's status.
 */
const TRANSITIONS = {
  draft: { active: ["admin", "sales"], archived: ["admin"] },
  active: { closed: ["admin", "sales"], archived: ["admin"] },
  closed: { active: ["admin"], archived: ["admin"] },
  archived: {},
};

const schoolRow = (r) => ({
  id: r.id,
  name: r.name,
  branch: r.branch ?? null,
  slug: r.slug,
  branchSlug: r.branch_slug,
  logoUrl: logoUrl(r.slug, r.branch_slug, r.logo_version ?? null),
  status: r.status ?? "active",
  createdAt: r.created_at,
  archivedAt: r.archived_at ?? null,
  tripCount: r.trip_count === undefined ? undefined : Number(r.trip_count),
});

const tripRow = (r) => ({
  id: r.id,
  schoolId: r.school_id,
  schoolName: r.school_name,
  schoolBranch: r.branch_name ?? null,
  title: r.trip_title,
  tourType: r.tour_type,
  destination: r.destination,
  academicYear: r.academic_year,
  paymentMode: r.payment_mode,
  status: r.status,
  templateKey: r.template_key,
  slug: r.trip_key,
  publicRegistration: r.public_registration,
  publicPath: publicPath(r),
  opensAt: r.opens_at,
  closesAt: r.closes_at,
  createdAt: r.created_at,
});

// Schools are derived from school_details rows; school_created_by = trip creator.
// school_status is always 'active' since we no longer track school-level archival.
const TRIP_SELECT = `
  SELECT sd.*, sd.created_by AS school_created_by, 'active'::text AS school_status
    FROM school_details sd`;

function firstFree(base, taken) {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * Schools, trips and their public registration pages. `actor` is always req.staff (never request input); changes
 * and their audit rows commit together.
 */
export function createCatalogService({ db, config }) {
  // Schools are derived from school_details rows grouped by school_id.
  // No separate schools table exists. This in-memory map caches newly created
  // school descriptors until their first trip is inserted into school_details.
  // Single-process only; a restart before the first trip is lost (ops.js always
  // creates school + trip in the same command).
  const pendingSchools = new Map();

  // Never hand out links that would silently open the staff portal: a partial per-variant setup without a fallback is a
  // configuration error, found when the app is built (config.js refuses it at start for the same reason).
  const unlinked = missingLinkHosts(config);
  if (unlinked.length > 0) {
    throw new Error(`Registration link hosts are incomplete: no host for ${unlinked.join(", ")}. Set a host for each template, or set PUBLIC_BASE_URL as the fallback.`);
  }
  // The full address to copy: the host of the portal that serves this trip's variant (template key), else PUBLIC_BASE_URL;
  // with neither set the panel adds its own origin to publicPath.
  const toTrip = (r) => {
    const t = tripRow(r);
    return { ...t, publicUrl: publicUrlFor(config, t.templateKey, t.publicPath) };
  };
  /**
   * Ownership: an admin manages every school; a salesperson manages the schools THEY created (trips.created_by) and
   * every trip of those schools. Anything else is answered as "not found", so ids of other people's records reveal
   * nothing. Enforced here, on every read and write, whatever the client sends.
   */
  const mayManage = (actor, schoolOwner) => actor?.role === "admin" || (Boolean(schoolOwner) && schoolOwner === actor?.id);

  // ------------------------------------------------------------------ schools
  async function listSchools(actor, { includeArchived = false } = {}) {
    const params = [];
    const where = ["school_id IS NOT NULL"];
    // Schools are always 'active' in the new schema (no school-level archival); includeArchived has no effect.
    if (actor?.role !== "admin") {
      params.push(actor?.id ?? null);
      where.push(`created_by = $${params.length}`);
    }
    const { rows } = await db.query(
      `SELECT school_id AS id,
              MIN(school_name) AS name,
              MIN(branch_name) AS branch,
              MIN(school_key) AS slug,
              MIN(branch_key) AS branch_slug,
              COUNT(*)::int AS trip_count,
              'active'::text AS status,
              NULL::timestamptz AS archived_at,
              MIN(created_at) AS created_at,
              MAX(CASE WHEN school_logo_data IS NOT NULL THEN floor(extract(epoch FROM school_logo_updated_at) * 1000)::bigint END) AS logo_version
         FROM school_details
        WHERE ${where.join(" AND ")}
        GROUP BY school_id
        ORDER BY MIN(school_name) LIMIT 500`,
      params,
    );
    return rows.map(schoolRow);
  }

  async function createSchool(actor, { name, branch = null }) {
    // The address words are fixed now and never change on a rename, so an address can't be moved to another school.
    const branchSlug = branch ? slugify(branch, "branch") : "main";
    const base = slugify(name, "school");
    const id = randomUUID();
    let descriptor;
    await withTransaction(db, async (client) => {
      // Serialise concurrent creates for the same base slug so races resolve to exactly one winner.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`school-create:${branchSlug}:${base}`]);
      // Check DB by normalised display name, not by slug — two different names may produce the same slug.
      const normalizedName = name.trim().toLowerCase().replace(/\s+/g, " ");
      const normalizedBranch = branch ? branch.trim().toLowerCase().replace(/\s+/g, " ") : null;
      const { rows: existing } = await client.query(
        `SELECT 1 FROM school_details
         WHERE regexp_replace(lower(school_name), '\\s+', ' ', 'g') = $1
           AND (($2::text IS NULL AND branch_name IS NULL)
                OR regexp_replace(lower(branch_name), '\\s+', ' ', 'g') = $2)
         LIMIT 1`,
        [normalizedName, normalizedBranch],
      );
      if (existing.length > 0) throw schoolExistsError();
      // Check in-memory pending for schools created but not yet given a trip.
      for (const [, s] of pendingSchools) {
        const pName = s.name.trim().toLowerCase().replace(/\s+/g, " ");
        const pBranch = s.branch ? s.branch.trim().toLowerCase().replace(/\s+/g, " ") : null;
        if (pName === normalizedName && pBranch === normalizedBranch) throw schoolExistsError();
      }
      // Check for similar slugs to pick a unique one.
      const { rows: taken } = await client.query(
        "SELECT school_key FROM school_details WHERE branch_key = $1 AND (school_key = $2 OR school_key LIKE $2 || '-%')",
        [branchSlug, base],
      );
      const slug = firstFree(base, new Set(taken.map((r) => r.school_key)));
      descriptor = { id, name, branch: branch ?? null, slug, branchSlug, createdBy: actor.id, status: "active", createdAt: new Date() };
      // Write to in-memory cache inside the transaction so subsequent lock-holders can see it.
      pendingSchools.set(id, descriptor);
      await recordAudit(client, actor, "school.create", "school", id, { name, branch });
    });
    return schoolRow({
      id, name, branch: branch ?? null, slug: descriptor.slug, branch_slug: branchSlug,
      status: "active", created_at: descriptor.createdAt, archived_at: null,
      trip_count: 0, logo_version: null,
    });
  }

  /** Renaming is admin-only. School-level status/archival is not supported (no schools table). */
  async function updateSchool(actor, id, { name, branch }) {
    if (actor.role !== "admin") throw forbiddenError();
    return withTransaction(db, async (client) => {
      // Lock all rows for this school before reading aggregate info.
      await client.query("SELECT id FROM school_details WHERE school_id = $1 FOR UPDATE", [id]);
      const { rows } = await client.query(
        `SELECT school_id, MIN(school_name) AS school_name, MIN(branch_name) AS branch_name,
                MIN(school_key) AS school_key, MIN(branch_key) AS branch_key,
                COUNT(*)::int AS trip_count, MIN(created_at) AS created_at,
                MAX(CASE WHEN school_logo_data IS NOT NULL THEN floor(extract(epoch FROM school_logo_updated_at) * 1000)::bigint END) AS logo_version
           FROM school_details WHERE school_id = $1 GROUP BY school_id`,
        [id],
      );
      if (!rows[0]) throw notFoundError();
      const current = rows[0];
      if (name !== undefined) {
        const newSlug = slugify(name, "school");
        const checkBranchKey = branch !== undefined ? (branch ? slugify(branch, "branch") : "main") : current.branch_key;
        if (newSlug !== current.school_key) {
          const { rows: nameConflict } = await client.query(
            "SELECT 1 FROM school_details WHERE school_key = $1 AND branch_key = $2 AND school_id != $3 LIMIT 1",
            [newSlug, checkBranchKey, id],
          );
          if (nameConflict.length > 0) throw schoolExistsError();
          for (const [, s] of pendingSchools) {
            if (s.slug === newSlug && s.branchSlug === checkBranchKey) throw schoolExistsError();
          }
        }
      }
      if (branch !== undefined) {
        const newBranchKey = branch ? slugify(branch, "branch") : "main";
        if (newBranchKey !== current.branch_key) {
          const { rows: conflict } = await client.query(
            "SELECT 1 FROM school_details WHERE school_key = $1 AND branch_key = $2 AND school_id != $3 LIMIT 1",
            [current.school_key, newBranchKey, id],
          );
          if (conflict.length > 0) throw schoolExistsError();
          for (const [, s] of pendingSchools) {
            if (s.slug === current.school_key && s.branchSlug === newBranchKey) throw schoolExistsError();
          }
        }
      }
      if (name !== undefined || branch !== undefined) {
        await client.query(
          `UPDATE school_details
              SET school_name = COALESCE($2, school_name),
                  branch_name = CASE WHEN $3 THEN $4 ELSE branch_name END,
                  updated_at = clock_timestamp()
            WHERE school_id = $1`,
          [id, name ?? null, branch !== undefined, branch ?? null],
        );
      }
      await recordAudit(client, actor, "school.update", "school", id, {
        name: name ?? undefined,
        previousName: name ? current.school_name : undefined,
        branch: branch !== undefined ? branch : undefined,
        previousBranch: branch !== undefined ? current.branch_name : undefined,
      });
      return schoolRow({
        id,
        name: name ?? current.school_name,
        branch: branch !== undefined ? (branch ?? null) : current.branch_name,
        slug: current.school_key,
        branch_slug: current.branch_key,
        status: "active",
        created_at: current.created_at,
        archived_at: null,
        trip_count: current.trip_count,
        logo_version: current.logo_version,
      });
    });
  }

  // -------------------------------------------------------------------- trips
  async function listTrips(actor, { schoolId } = {}) {
    const where = [];
    const params = [];
    if (schoolId) {
      params.push(schoolId);
      where.push(`sd.school_id = $${params.length}`);
    }
    if (actor?.role !== "admin") {
      params.push(actor?.id ?? null);
      where.push(`sd.created_by = $${params.length}`);
    }
    const { rows } = await db.query(
      `${TRIP_SELECT} ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY sd.created_at DESC LIMIT 500`,
      params,
    );
    return rows.map(toTrip);
  }

  /** One trip, if `actor` may manage it (no actor: internal use after a change the caller already authorised). */
  async function getTrip(id, actor = null) {
    const { rows } = await db.query(`${TRIP_SELECT} WHERE sd.id = $1`, [id]);
    if (!rows[0] || (actor && !mayManage(actor, rows[0].school_created_by))) throw notFoundError();
    return toTrip(rows[0]);
  }

  /**
   * Creates a trip. `schoolIdOrDescriptor` is either a UUID (existing school with rows in school_details) or the
   * school descriptor object returned by createSchool (for a brand-new school before its first trip exists in DB).
   */
  async function createTrip(actor, schoolIdOrDescriptor, input) {
    const isDescriptor = typeof schoolIdOrDescriptor === "object" && schoolIdOrDescriptor !== null;
    return withTransaction(db, async (client) => {
      let school;
      if (isDescriptor) {
        school = schoolIdOrDescriptor;
      } else {
        const schoolId = schoolIdOrDescriptor;
        // Check in-memory cache for a school created in this process before its first trip.
        if (pendingSchools.has(schoolId)) {
          school = pendingSchools.get(schoolId);
        } else {
          const { rows } = await client.query(
            `SELECT school_id AS id, school_name AS name, branch_name AS branch,
                    school_key AS slug, branch_key AS "branchSlug", created_by AS "createdBy"
               FROM school_details WHERE school_id = $1 ORDER BY created_at LIMIT 1 FOR SHARE`,
            [schoolId],
          );
          if (!rows[0]) throw notFoundError();
          school = { ...rows[0], status: "active" };
        }
      }
      const createdBy = school.createdBy ?? school.created_by ?? null;
      if (!mayManage(actor, createdBy)) throw notFoundError();

      // The trip's address word is fixed now (unique within the school) and never changes on a rename.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`trip-slug:${school.id}`]);
      const base = slugify(input.title, "trip");
      const { rows: taken } = await client.query(
        "SELECT trip_key FROM school_details WHERE school_id = $1 AND (trip_key = $2 OR trip_key LIKE $2 || '-%')",
        [school.id, base],
      );
      const slug = firstFree(base, new Set(taken.map((r) => r.trip_key)));
      const { rows } = await client.query(
        `INSERT INTO school_details (school_id, school_key, branch_key, trip_key, school_name, branch_name,
           trip_title, tour_type, destination, academic_year, payment_mode, opens_at, closes_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
        [school.id, school.slug, school.branchSlug ?? school.branch_slug ?? "main", slug,
         school.name, school.branch ?? null,
         input.title, input.tourType, input.destination ?? null, input.academicYear ?? null,
         input.paymentMode, input.opensAt ?? null, input.closesAt ?? null, actor.id],
      );
      // First trip persisted: remove from in-memory pending cache.
      pendingSchools.delete(school.id);
      await recordAudit(client, actor, "trip.create", "trip", rows[0].id, {
        title: input.title,
        tourType: input.tourType,
        paymentMode: input.paymentMode,
        academicYear: input.academicYear ?? null,
      });
      return rows[0].id;
    }).then(getTrip);
  }

  async function updateTrip(actor, id, patch) {
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(`${TRIP_SELECT} WHERE sd.id = $1 FOR UPDATE OF sd`, [id]);
      const trip = rows[0];
      if (!trip || !mayManage(actor, trip.school_created_by)) throw notFoundError();
      if (trip.status === "archived") throw invalidTransitionError("archived", "edited");
      const changesKind =
        (patch.tourType !== undefined && patch.tourType !== trip.tour_type) ||
        (patch.paymentMode !== undefined && patch.paymentMode !== trip.payment_mode);
      if (changesKind && trip.status !== "draft") throw tripLockedError();

      const has = (k) => Object.prototype.hasOwnProperty.call(patch, k);
      const merged = {
        title: patch.title ?? trip.trip_title,
        tourType: patch.tourType ?? trip.tour_type,
        paymentMode: patch.paymentMode ?? trip.payment_mode,
        destination: has("destination") ? patch.destination : trip.destination,
        academicYear: has("academicYear") ? patch.academicYear : trip.academic_year,
        opensAt: has("opensAt") ? patch.opensAt : trip.opens_at,
        closesAt: has("closesAt") ? patch.closesAt : trip.closes_at,
      };
      await client.query(
        `UPDATE school_details SET trip_title = $2, tour_type = $3, payment_mode = $4, destination = $5,
                                   academic_year = $6, opens_at = $7, closes_at = $8, updated_at = clock_timestamp()
          WHERE id = $1`,
        [id, merged.title, merged.tourType, merged.paymentMode, merged.destination ?? null,
         merged.academicYear ?? null, merged.opensAt ?? null, merged.closesAt ?? null],
      );
      await recordAudit(client, actor, "trip.update", "trip", id, {
        title: merged.title,
        tourType: merged.tourType,
        paymentMode: merged.paymentMode,
      });
    });
    return getTrip(id);
  }

  async function changeTripStatus(actor, id, status) {
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(`${TRIP_SELECT} WHERE sd.id = $1 FOR UPDATE OF sd`, [id]);
      const trip = rows[0];
      if (!trip || !mayManage(actor, trip.school_created_by)) throw notFoundError();
      const allowedRoles = TRANSITIONS[trip.status]?.[status];
      if (!allowedRoles) throw invalidTransitionError(trip.status, status);
      if (!allowedRoles.includes(actor.role)) throw forbiddenError();
      // school_status is always 'active' in the new schema; schoolArchivedError is never thrown here.
      await client.query(
        `UPDATE school_details SET status = $2,
            archived_at = CASE WHEN $2 = 'archived' THEN COALESCE(archived_at, clock_timestamp()) ELSE NULL END,
            updated_at = clock_timestamp()
          WHERE id = $1`,
        [id, status],
      );
      await recordAudit(client, actor, "trip.status_change", "trip", id, { from: trip.status, to: status });
    });
    return getTrip(id);
  }

  /**
   * Turns a trip's public page on or off. Any staff member who may manage the trip (admin or sales) may do it; an
   * archived trip can't be changed. Off by default; turning it on does NOT open a draft or closed trip by itself.
   */
  async function setPublicRegistration(actor, id, enabled) {
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(`${TRIP_SELECT} WHERE sd.id = $1 FOR UPDATE OF sd`, [id]);
      if (!rows[0] || !mayManage(actor, rows[0].school_created_by)) throw notFoundError();
      if (rows[0].status === "archived") throw invalidTransitionError("archived", "changed");
      if (rows[0].public_registration === enabled) return; // nothing to change, nothing to audit
      await client.query(
        "UPDATE school_details SET public_registration = $2, updated_at = clock_timestamp() WHERE id = $1",
        [id, enabled],
      );
      await recordAudit(client, actor, enabled ? "trip.public_on" : "trip.public_off", "trip", id, { publicRegistration: enabled });
    });
    return getTrip(id);
  }

  // ------------------------------------------------------------ school logos
  /**
   * Sets a school's logo (admin only, like other school changes). `bytes` is the raw upload; its type is decided from
   * the bytes themselves (PNG, JPEG or WebP; never SVG), whatever the request claimed. At most 512 KB.
   */
  async function setSchoolLogo(actor, id, bytes) {
    if (actor.role !== "admin") throw forbiddenError();
    const type = sniffImageType(bytes);
    if (!type) throw logoInvalidError("Upload a PNG, JPEG or WebP image.");
    if (bytes.length > LOGO_MAX_BYTES) throw logoInvalidError("The logo can be at most 512 KB.");
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        "SELECT school_id FROM school_details WHERE school_id = $1 LIMIT 1 FOR UPDATE",
        [id],
      );
      if (!rows[0]) throw notFoundError();
      await client.query(
        `UPDATE school_details SET school_logo_data = $2, school_logo_type = $3, school_logo_updated_at = clock_timestamp(), updated_at = clock_timestamp()
          WHERE school_id = $1`,
        [id, bytes, type],
      );
      await recordAudit(client, actor, "school.logo_set", "school", id, { contentType: type, bytes: bytes.length });
    });
    return getSchool(id);
  }

  async function removeSchoolLogo(actor, id) {
    if (actor.role !== "admin") throw forbiddenError();
    await withTransaction(db, async (client) => {
      const { rows } = await client.query(
        "SELECT school_id FROM school_details WHERE school_id = $1 LIMIT 1 FOR UPDATE",
        [id],
      );
      if (!rows[0]) throw notFoundError();
      const { rowCount } = await client.query(
        `UPDATE school_details SET school_logo_data = NULL, school_logo_type = NULL, school_logo_updated_at = NULL, updated_at = clock_timestamp()
          WHERE school_id = $1 AND school_logo_data IS NOT NULL`,
        [id],
      );
      if (rowCount) {
        await recordAudit(client, actor, "school.logo_remove", "school", id, {});
      }
    });
    return getSchool(id);
  }

  async function getSchool(id) {
    const { rows } = await db.query(
      `SELECT school_id AS id,
              MIN(school_name) AS name,
              MIN(branch_name) AS branch,
              MIN(school_key) AS slug,
              MIN(branch_key) AS branch_slug,
              'active'::text AS status,
              NULL::timestamptz AS archived_at,
              COUNT(*)::int AS trip_count,
              MIN(created_at) AS created_at,
              MAX(CASE WHEN school_logo_data IS NOT NULL THEN floor(extract(epoch FROM school_logo_updated_at) * 1000)::bigint END) AS logo_version
         FROM school_details WHERE school_id = $1 GROUP BY school_id`,
      [id],
    );
    if (!rows[0]) throw notFoundError();
    return schoolRow(rows[0]);
  }

  /** Public: the logo image by the school's address words, or null. Logos are not secret (they appear on public pages). */
  async function schoolLogo(slug, branchSlug) {
    if (!SLUG.test(slug ?? "") || !SLUG.test(branchSlug ?? "")) return null;
    const { rows } = await db.query(
      "SELECT school_logo_data AS data, school_logo_type AS content_type FROM school_details WHERE school_key = $1 AND branch_key = $2 AND school_logo_data IS NOT NULL LIMIT 1",
      [slug, branchSlug],
    );
    return rows[0] ? { contentType: rows[0].content_type, data: rows[0].data } : null;
  }

  // ------------------------------------------------------------ public pages
  /**
   * Per-IP limit: counts every lookup (valid or not) in the window. In-memory sliding window per IP.
   * Memory stays bounded: records whose window has passed are swept out (at most once per window), and the number of tracked
   * addresses never exceeds maxTracked (the least recently seen are dropped first), however many addresses call.
   */
  const lookupWindows = new Map();
  let nextLookupSweep = 0;
  const sweepLookups = (now, cutoff) => {
    for (const [key, hits] of lookupWindows) if (hits[hits.length - 1] <= cutoff) lookupWindows.delete(key);
    nextLookupSweep = now + config.joinLookups.windowSeconds * 1000;
  };
  function guardLookup(ip) {
    if (!ip) return;
    const { windowSeconds, max, maxTracked = 10000 } = config.joinLookups;
    const now = Date.now();
    const cutoff = now - windowSeconds * 1000;
    if (now >= nextLookupSweep) sweepLookups(now, cutoff);
    const hits = (lookupWindows.get(ip) ?? []).filter((ts) => ts > cutoff);
    if (hits.length >= max) {
      const wait = Math.max(1, Math.ceil((hits[0] + windowSeconds * 1000 - now) / 1000));
      throw lookupRateLimitedError(wait);
    }
    hits.push(now);
    lookupWindows.delete(ip); // re-insert: the Map's order is then least- to most-recently seen
    if (lookupWindows.size >= maxTracked) {
      sweepLookups(now, cutoff);
      for (const key of lookupWindows.keys()) {
        if (lookupWindows.size < maxTracked) break;
        lookupWindows.delete(key);
      }
    }
    lookupWindows.set(ip, hits);
  }

  const validSlugs = (p) => p && [p.school, p.branch, p.trip].every((v) => typeof v === "string" && SLUG.test(v));
  const PUBLIC_SELECT = `
    SELECT sd.id AS trip_id, sd.trip_title AS title, sd.destination, sd.academic_year, sd.tour_type,
           sd.template_key, sd.status AS trip_status, sd.public_registration,
           ((sd.opens_at IS NULL OR sd.opens_at <= clock_timestamp())
            AND (sd.closes_at IS NULL OR sd.closes_at > clock_timestamp())) AS in_window,
           sd.school_name, sd.branch_name AS school_branch, 'active'::text AS school_status,
           sd.school_key AS school_slug, sd.branch_key AS school_branch_slug,
           floor(extract(epoch FROM sd.school_logo_updated_at) * 1000)::bigint AS logo_version,
           sd.is_deployed
      FROM school_details sd
     WHERE sd.school_key = $1 AND sd.branch_key = $2 AND sd.trip_key = $3`;
  /**
   * A trip is visible on its public page only when its school is active, it is published (active or closed, not a draft
   * or archived) and staff have switched public registration ON. Everything else is the same "not available" answer.
   */
  /**
   * Which trip a portal template is deployed for (is_deployed = true in school_details). A deployed row takes NEW
   * registrations only for that trip; without is_deployed the trip is accepted only if PORTAL_BINDING_REQUIRED is off.
   * Decided here, on the server, from the database: nothing the browser or the portal sends can change it.
   */
  const isBoundTrip = (r) => r.is_deployed || !config.requireBinding;
  const isPublished = (r) => r && r.school_status === "active" && r.public_registration && ["active", "closed"].includes(r.trip_status);

  /**
   * The public page: what a parent may see about a trip, found from the address words. The words are NOT a secret
   * and grant nothing by themselves: they only name a trip, and whether it takes registrations is decided here, on the
   * server, from the database. Returns no ids. Rate limited per IP.
   */
  async function resolvePublicTrip(slugs, ip, { portal = null } = {}) {
    guardLookup(ip);
    if (!validSlugs(slugs)) throw publicTripNotFoundError();
    const { rows } = await db.query(PUBLIC_SELECT, [slugs.school, slugs.branch, slugs.trip]);
    const r = rows[0];
    if (!isPublished(r)) throw publicTripNotFoundError();
    // Only the trip bound to THIS portal deployment is described, and only while it is active. Any other trip (another
    // deployment's, an unbound one, a closed one) gets the same generic "not available" answer, so nothing about it leaks.
    // The portal is proven by its secret (middleware/portal-identity.js). With PORTAL_BINDING_REQUIRED a caller that is no
    // portal sees nothing; without it (local development) a caller that is no portal is not restricted, but a proven portal is.
    if (r.trip_status !== "active") throw publicTripNotFoundError();
    if (config.requireBinding ? portal === null || r.template_key !== portal || !r.is_deployed : portal !== null && (r.template_key !== portal || !r.is_deployed)) {
      throw publicTripNotFoundError();
    }
    const logo = logoUrl(r.school_slug, r.school_branch_slug, r.logo_version);
    return {
      school: { name: r.school_name, ...(r.school_branch ? { branch: r.school_branch } : {}), ...(logo ? { logo } : {}) },
      trip: { title: r.title, destination: r.destination, tourType: r.tour_type },
      registrationOpen: r.trip_status === "active" && r.in_window && isBoundTrip(r),
    };
  }

  /**
   * For registration and enrolment: the same check INSIDE the caller's transaction, with the trip row locked FOR SHARE so
   * it can't be closed or made private while this commits. Not published -> 404; published but not open -> 409.
   */
  async function resolvePublicTripForRegistration(client, slugs, { portal = null } = {}) {
    if (!validSlugs(slugs)) throw publicTripNotFoundError();
    const { rows } = await client.query(`${PUBLIC_SELECT} FOR SHARE OF sd`, [slugs.school, slugs.branch, slugs.trip]);
    const r = rows[0];
    if (!isPublished(r)) throw publicTripNotFoundError();
    if (r.trip_status !== "active" || !r.in_window || !isBoundTrip(r)) throw tripNotOpenError();
    // Which portal sent this, as proven by its secret (middleware/portal-identity.js), never as claimed by the browser. A trip is
    // accepted only from the portal of ITS template. With PORTAL_BINDING_REQUIRED a request with no proven portal is refused too.
    if (config.requireBinding ? portal === null || r.template_key !== portal : portal !== null && r.template_key !== portal) throw tripNotOpenError();
    return {
      tripId: r.trip_id, schoolName: r.school_name, tourType: r.tour_type,
      title: r.title, destination: r.destination, academicYear: r.academic_year,
    };
  }

  return {
    listSchools, createSchool, updateSchool, setSchoolLogo, removeSchoolLogo, schoolLogo,
    listTrips, getTrip, createTrip, updateTrip, changeTripStatus, setPublicRegistration,
    resolvePublicTrip, resolvePublicTripForRegistration,
    /** Test hook: how many addresses the lookup limiter is tracking. */
    trackedLookupAddresses: () => lookupWindows.size,
    /** True when PORTAL_BINDING_REQUIRED is on: then a sign-up must come from a trip's page (see registrations). */
    requiresPortalBinding: Boolean(config.requireBinding),
  };
}
