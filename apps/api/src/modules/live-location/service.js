import { withTransaction } from "../../db/transaction.js";
import { recordAudit } from "../staff/audit.js";
import { invalidFixError, notFoundError, notSharingError, notTeamLeadError, notTeamLeaderEnrolmentError, tooFrequentError, tripNotActiveError } from "./errors.js";

/**
 * Live location of a trip's team lead, for that trip's parents (see 018_trip_live_location.sql).
 *
 *   staff (sales managing the trip, or admin) choose the team lead: one of the trip's enrolments registered as "Team Leader"
 *   the team lead starts sharing, sends a position about every 5 minutes, and stops
 *   parents enrolled in that trip read the latest position
 *
 * Every rule is checked here against the signed-in identity (req.auth / req.staff). The browser only ever names one of
 * ITS OWN enrolments; the trip, the role and the permission are looked up from that. Only the latest position is kept.
 *
 * Live location state is stored in school_details.live_location JSONB:
 *   {tracker_login_id, assigned_at, assigned_by_login_id, status, sharing_session_id,
 *    started_at, stopped_at, stop_reason, latitude, longitude, accuracy_m,
 *    captured_at, received_at, updated_at}
 *
 * Sessions are stored in login_details.sessions JSONB. The sharing_session_id references
 * a session object's `id` field within sessions. Validity is checked inline.
 */
export const DEFAULT_LIVE_LOCATION_POLICY = Object.freeze({
  updateIntervalSeconds: 300, // the team lead's phone sends a position this often; parents' pages refresh this often
  staleAfterSeconds: 720, // older than this, a position is shown as "may be out of date" (two missed updates plus slack)
  minUpdateGapSeconds: 45, // the server refuses updates closer together than this (a broken or abusive client)
  maxFutureSkewSeconds: 120, // a capture time this far in the future is refused (phone clock wrong, or forged)
  maxFixAgeSeconds: 900, // a capture time older than this is refused (a stale or replayed reading)
  retentionSeconds: 86400, // sharing with no update for this long is ended and its position wiped (housekeeping)
});

const TEAM_LEADER_ROLE = "team_leader";
const seconds = (a, b) => (a.getTime() - b.getTime()) / 1000;

export function createLiveLocationService({ db, catalog, policy: overrides = {} }) {
  const policy = { ...DEFAULT_LIVE_LOCATION_POLICY, ...overrides };
  const nowFrom = async (q) => (await q.query("SELECT clock_timestamp() AS now")).rows[0].now;

  /**
   * What a reader may know right now. A position is only returned while sharing is genuinely on:
   * the trip is active, the sharing sign-in is still valid, and the position isn't past the retention limit.
   */
  function stateOf(r, now) {
    if (r.trip_status !== "active") return { state: "ended", location: null };
    const ll = r.live_location;
    if (!ll || ll.status !== "sharing") return { state: ll?.stopped_at ? "stopped" : "not_started", location: null };
    // Check sharing session validity via sessions JSONB
    const session = (r.sessions ?? []).find((s) => s.id === ll.sharing_session_id);
    const sessionValid = session && !session.revoke_reason && session.expires_at && new Date(session.expires_at) > now;
    if (!sessionValid) return { state: "stopped", location: null };
    const lastActivity = ll.received_at ? new Date(ll.received_at) : new Date(ll.started_at);
    if (seconds(now, lastActivity) > policy.retentionSeconds) return { state: "stopped", location: null };
    if (ll.latitude === null || ll.latitude === undefined) return { state: "waiting", location: null };
    const location = {
      latitude: ll.latitude,
      longitude: ll.longitude,
      accuracyM: ll.accuracy_m === null || ll.accuracy_m === undefined ? null : Math.round(ll.accuracy_m),
      capturedAt: ll.captured_at,
      receivedAt: ll.received_at,
    };
    return { state: seconds(now, new Date(ll.captured_at)) > policy.staleAfterSeconds ? "stale" : "live", location };
  }

  /**
   * The caller's OWN enrolment row and the trip's live location. Anyone else's enrolment gives not-found.
   * Returns: { enrolment_id, participant_role, trip_id, trip_status, trip_title, destination, school, branch, live_location, sessions }
   */
  async function loadForParent(q, auth, enrolmentId, { lock = false } = {}) {
    const { rows } = await q.query(
      `SELECT od.id AS enrolment_id, od.participant_role,
              sd.id AS trip_id, sd.status AS trip_status, sd.trip_title AS title, sd.destination,
              sd.school_name AS school, sd.branch_name AS branch,
              sd.live_location,
              ld.sessions
         FROM onboarding_details od
         JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
         JOIN login_details ld ON ld.id = (sd.live_location->>'tracker_login_id')::uuid
        WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL
        ${lock ? "FOR UPDATE OF od" : ""}`,
      [enrolmentId, auth.registrationId],
    );
    // If live_location has no tracker, we still need to load (state = not_started)
    if (!rows[0]) {
      const { rows: noTracker } = await q.query(
        `SELECT od.id AS enrolment_id, od.participant_role,
                sd.id AS trip_id, sd.status AS trip_status, sd.trip_title AS title, sd.destination,
                sd.school_name AS school, sd.branch_name AS branch,
                sd.live_location, NULL::jsonb AS sessions
           FROM onboarding_details od
           JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
          WHERE od.id = $1 AND od.login_id = $2 AND od.school_key IS NOT NULL
          ${lock ? "FOR UPDATE OF od" : ""}`,
        [enrolmentId, auth.registrationId],
      );
      if (!noTracker[0]) throw notFoundError();
      return { ...noTracker[0], sessions: [] };
    }
    return { ...rows[0], sessions: rows[0].sessions ?? [] };
  }

  const tripBody = (r) => ({ title: r.title, destination: r.destination, school: r.school, branch: r.branch, status: r.trip_status });

  /** GET for a parent (or the team lead): the trip, the state, and the latest position when there is one to show. */
  async function view(auth, enrolmentId) {
    const r = await loadForParent(db, auth, enrolmentId);
    const now = await nowFrom(db);
    const { state, location } = stateOf(r, now);
    const ll = r.live_location;
    const trackerLoginId = ll?.tracker_login_id ?? null;
    const isTeamLead = trackerLoginId !== null && trackerLoginId === String(auth.registrationId);
    return {
      trip: tripBody(r),
      state,
      location,
      sharingSince: ["live", "stale", "waiting"].includes(state) ? ll?.started_at : null,
      teamLead: isTeamLead
        ? {
            canShare: r.trip_status === "active",
            sharingHere: ll?.status === "sharing" && ll?.sharing_session_id === auth.sessionId && ["live", "stale", "waiting"].includes(state),
          }
        : null,
      policy: { updateIntervalSeconds: policy.updateIntervalSeconds, staleAfterSeconds: policy.staleAfterSeconds },
      serverTime: now,
    };
  }

  /** The row for the team lead's own trip, locked; refuses anyone who isn't the chosen team lead of an active trip. */
  async function lockAsTeamLead(q, auth, enrolmentId) {
    const r = await loadForParent(q, auth, enrolmentId);
    const ll = r.live_location;
    const trackerLoginId = ll?.tracker_login_id ?? null;
    if (trackerLoginId === null || trackerLoginId !== String(auth.registrationId)) throw notTeamLeadError();
    // Lock the school_details row
    await q.query("SELECT 1 FROM school_details WHERE id = $1 FOR UPDATE", [r.trip_id]);
    const fresh = await loadForParent(q, auth, enrolmentId);
    const freshLl = fresh.live_location;
    if ((freshLl?.tracker_login_id ?? null) !== String(auth.registrationId)) throw notTeamLeadError();
    if (fresh.trip_status !== "active") throw tripNotActiveError();
    return fresh;
  }

  /** Start Live Location. Sharing belongs to the sign-in that started it; starting on another device takes it over. */
  async function start(auth, enrolmentId) {
    await withTransaction(db, async (q) => {
      const r = await lockAsTeamLead(q, auth, enrolmentId);
      const ll = r.live_location;
      const alreadyHere = ll?.status === "sharing" && ll?.sharing_session_id === auth.sessionId;
      if (alreadyHere) return;
      await q.query(
        `UPDATE school_details
            SET live_location = COALESCE(live_location, '{}'::jsonb) ||
                  jsonb_build_object('status', 'sharing', 'sharing_session_id', $2,
                                     'started_at', clock_timestamp(), 'stopped_at', NULL, 'stop_reason', NULL,
                                     'latitude', NULL, 'longitude', NULL, 'accuracy_m', NULL,
                                     'captured_at', NULL, 'received_at', NULL, 'updated_at', clock_timestamp()),
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [r.trip_id, auth.sessionId],
      );
    });
    return view(auth, enrolmentId);
  }

  /** One position from the team lead's phone. Replaces the previous one; nothing older is kept. */
  async function update(auth, { enrolmentId, latitude, longitude, accuracy = null, capturedAt }) {
    if (latitude === 0 && longitude === 0) throw invalidFixError("That location isn't valid.");
    await withTransaction(db, async (q) => {
      const r = await lockAsTeamLead(q, auth, enrolmentId);
      const now = await nowFrom(q);
      const ll = r.live_location;
      if (ll?.status !== "sharing" || ll?.sharing_session_id !== auth.sessionId) throw notSharingError();
      if (stateOf(r, now).state === "stopped") throw notSharingError();
      const captured = new Date(capturedAt);
      if (seconds(captured, now) > policy.maxFutureSkewSeconds) throw invalidFixError("The location's time is in the future. Check the phone's date and time.");
      if (seconds(now, captured) > policy.maxFixAgeSeconds) throw invalidFixError("That location is too old to share.");
      if (ll.captured_at && captured < new Date(ll.captured_at)) throw invalidFixError("A newer location has already been shared.");
      if (ll.received_at && seconds(now, new Date(ll.received_at)) < policy.minUpdateGapSeconds) {
        throw tooFrequentError(Math.ceil(policy.minUpdateGapSeconds - seconds(now, new Date(ll.received_at))));
      }
      await q.query(
        `UPDATE school_details
            SET live_location = live_location ||
                  jsonb_build_object('latitude', $2, 'longitude', $3, 'accuracy_m', $4,
                                     'captured_at', $5, 'received_at', clock_timestamp(), 'updated_at', clock_timestamp()),
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [r.trip_id, latitude, longitude, accuracy, captured],
      );
    });
    return view(auth, enrolmentId);
  }

  /** Stop Live Location (the team lead). The position is wiped at once. Stopping twice is harmless. */
  async function stop(auth, enrolmentId) {
    await withTransaction(db, async (q) => {
      const r = await loadForParent(q, auth, enrolmentId);
      const ll = r.live_location;
      const trackerLoginId = ll?.tracker_login_id ?? null;
      if (trackerLoginId === null || trackerLoginId !== String(auth.registrationId)) throw notTeamLeadError();
      await q.query(
        `UPDATE school_details
            SET live_location = live_location ||
                  jsonb_build_object('status', 'off', 'stop_reason', 'team_lead_stopped',
                                     'stopped_at', clock_timestamp(), 'sharing_session_id', NULL,
                                     'latitude', NULL, 'longitude', NULL, 'accuracy_m', NULL,
                                     'captured_at', NULL, 'received_at', NULL, 'updated_at', clock_timestamp()),
                updated_at = clock_timestamp()
          WHERE id = $1 AND live_location->>'status' = 'sharing'`,
        [r.trip_id],
      );
    });
    return view(auth, enrolmentId);
  }

  /**
   * The trips the signed-in person has been CHOSEN by staff to share for (the mobile app's trip list). Registering as
   * "Team Leader" alone puts nothing here. Each entry is the same view a parent gets, plus the caller's enrolment id.
   */
  async function assignedTrips(auth) {
    const { rows } = await db.query(
      `SELECT od.id AS enrolment_id
         FROM onboarding_details od
         JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
        WHERE od.login_id = $1 AND od.school_key IS NOT NULL
          AND sd.live_location->>'tracker_login_id' = $1::text
        ORDER BY (sd.status = 'active') DESC, od.registered_at DESC`,
      [auth.registrationId],
    );
    return Promise.all(rows.map(async (r) => ({ enrolmentId: r.enrolment_id, ...(await view(auth, r.enrolment_id)) })));
  }

  // ------------------------------------------------------------------ staff

  /** For staff managing the trip: who may share (Team Leader enrolments), who is chosen, and the current state. */
  async function staffView(actor, tripId) {
    await catalog.getTrip(tripId, actor); // not found unless this person manages the trip
    const { rows } = await db.query(
      `SELECT sd.id AS trip_id, sd.trip_title AS title, sd.destination, sd.status AS trip_status,
              sd.school_name AS school, sd.branch_name AS branch, sd.live_location,
              CASE WHEN sd.live_location->>'tracker_login_id' IS NOT NULL
                   THEN (SELECT ld.sessions FROM login_details ld WHERE ld.id = (sd.live_location->>'tracker_login_id')::uuid)
                   ELSE NULL
              END AS sessions
         FROM school_details sd WHERE sd.id = $1`,
      [tripId],
    );
    const r = rows[0];
    if (!r) throw notFoundError();
    const { rows: candidates } = await db.query(
      `SELECT od.id AS enrolment_id, ld.first_name, ld.last_name, ld.email_normalized
         FROM onboarding_details od
         JOIN login_details ld ON ld.id = od.login_id
        WHERE od.school_key = (SELECT school_key FROM school_details WHERE id = $1)
          AND od.branch_key = (SELECT branch_key FROM school_details WHERE id = $1)
          AND od.trip_key   = (SELECT trip_key   FROM school_details WHERE id = $1)
          AND od.participant_role = $2
        ORDER BY od.registered_at`,
      [tripId, TEAM_LEADER_ROLE],
    );
    const now = await nowFrom(db);
    const { state, location } = stateOf({ ...r, sessions: r.sessions ?? [] }, now);
    const ll = r.live_location;
    return {
      state,
      location,
      sharingSince: ["live", "stale", "waiting"].includes(state) ? ll?.started_at : null,
      teamLeadEnrolmentId: ll?.tracker_enrolment_id ?? null,
      candidates: candidates.map((c) => ({ enrolmentId: c.enrolment_id, name: `${c.first_name} ${c.last_name}`.trim(), email: c.email_normalized })),
      policy: { updateIntervalSeconds: policy.updateIntervalSeconds, staleAfterSeconds: policy.staleAfterSeconds },
      serverTime: now,
    };
  }

  /** Chooses (or clears) the trip's team lead. Changing it ends any sharing in progress and wipes the position. */
  async function assignTeamLead(actor, tripId, enrolmentId) {
    await catalog.getTrip(tripId, actor);
    await withTransaction(db, async (q) => {
      let trackerLoginId = null;
      if (enrolmentId) {
        const { rows } = await q.query(
          `SELECT od.login_id FROM onboarding_details od
            WHERE od.id = $1
              AND od.school_key = (SELECT school_key FROM school_details WHERE id = $2)
              AND od.branch_key = (SELECT branch_key FROM school_details WHERE id = $2)
              AND od.trip_key   = (SELECT trip_key   FROM school_details WHERE id = $2)
              AND od.participant_role = $3`,
          [enrolmentId, tripId, TEAM_LEADER_ROLE],
        );
        if (!rows[0]) throw notTeamLeaderEnrolmentError();
        trackerLoginId = rows[0].login_id;
      }
      // Lock and check current state
      await q.query("SELECT 1 FROM school_details WHERE id = $1 FOR UPDATE", [tripId]);
      const { rows: cur } = await q.query("SELECT live_location FROM school_details WHERE id = $1", [tripId]);
      const currentTrackerId = cur[0]?.live_location?.tracker_login_id ?? null;
      if (currentTrackerId === (trackerLoginId ? String(trackerLoginId) : null)) return;
      // End any sharing in progress
      await q.query(
        `UPDATE school_details
            SET live_location = COALESCE(live_location, '{}'::jsonb) ||
                  CASE WHEN live_location->>'status' = 'sharing'
                       THEN jsonb_build_object('status', 'off', 'stop_reason', 'team_lead_changed',
                                               'stopped_at', clock_timestamp(), 'sharing_session_id', NULL,
                                               'latitude', NULL, 'longitude', NULL, 'accuracy_m', NULL,
                                               'captured_at', NULL, 'received_at', NULL)
                       ELSE '{}'::jsonb
                  END ||
                  jsonb_build_object('tracker_login_id', $2::text, 'tracker_enrolment_id', $3::text,
                                     'assigned_by_login_id', $4::text, 'assigned_at', clock_timestamp(),
                                     'updated_at', clock_timestamp()),
                updated_at = clock_timestamp()
          WHERE id = $1`,
        [tripId, trackerLoginId ? String(trackerLoginId) : null, enrolmentId ?? null, actor.id ? String(actor.id) : null],
      );
      await recordAudit(q, actor, "trip.team_lead_assign", "trip", tripId, { enrolmentId: enrolmentId ?? null });
    });
    return staffView(actor, tripId);
  }

  /**
   * Housekeeping (hourly): ends sharing that has had no update for the retention period, or whose sign-in has ended,
   * and wipes its position.
   */
  async function purgeExpired() {
    return db.query(
      `UPDATE school_details
          SET live_location = live_location ||
                jsonb_build_object('status', 'off', 'stop_reason', 'expired',
                                   'stopped_at', clock_timestamp(), 'sharing_session_id', NULL,
                                   'latitude', NULL, 'longitude', NULL, 'accuracy_m', NULL,
                                   'captured_at', NULL, 'received_at', NULL, 'updated_at', clock_timestamp()),
              updated_at = clock_timestamp()
        WHERE live_location->>'status' = 'sharing'
          AND (
            GREATEST(
              (live_location->>'received_at')::timestamptz,
              (live_location->>'started_at')::timestamptz
            ) < clock_timestamp() - make_interval(secs => $1)
            OR NOT EXISTS (
              SELECT 1 FROM login_details ld, jsonb_array_elements(ld.sessions) s
               WHERE ld.id = (live_location->>'tracker_login_id')::uuid
                 AND s->>'id' = live_location->>'sharing_session_id'
                 AND s->>'revoke_reason' IS NULL
                 AND (s->>'expires_at')::timestamptz > clock_timestamp()
            )
          )`,
      [policy.retentionSeconds],
    );
  }

  return { policy, view, start, update, stop, assignedTrips, staffView, assignTeamLead, purgeExpired };
}
