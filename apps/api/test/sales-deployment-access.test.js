import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, submitEnrolment } from "./harness.js";
import { createTestPool, registrationFields, resetTables, slugsOf } from "./helpers.js";

// Sales authorization for itinerary and trip-document access.
//
// Model: on a public portal (a verified x-portal-key) any signed-in Sales user may use the ONE trip bound to that portal
// (is_deployed = true for that template_key) and no other trip. With no verified portal (a direct API call, or the older
// single-deployment configuration) a Sales user may access a trip only if they are listed in school_details.sales_assigned.
// The portal rule is proven in sales-portal-access.test.js.
//
// Helpers
// -------
// insertSchoolDetails(pool, trip, { salesIds, isDeployed, templateKey })
//   Inserts (or upserts) a school_details row for `trip`, assigning the given sales
//   user IDs to it. `templateKey` and `isDeployed` default to what `trip` implies.

async function insertSchoolDetails(pool, trip, { salesIds = [], isDeployed = false } = {}) {
  const { school: schoolKey, branch: branchKey, trip: tripKey } = slugsOf(trip);
  // tour_type and payment_mode are inferred from the trip's publicPath template key.
  // We read them from the trips table to avoid hardcoding.
  const { rows: [t] } = await pool.query(
    "SELECT tour_type, payment_mode, trip_title AS title, school_name FROM school_details WHERE trip_key = $1 LIMIT 1",
    [tripKey],
  );
  if (!t) throw new Error(`Trip ${tripKey} not found in DB`);
  const idsLiteral = salesIds.length ? `ARRAY[${salesIds.map((_, i) => `$${i + 7}`).join(",")}]::uuid[]` : "'{}'::uuid[]";
  const params = [schoolKey, branchKey, tripKey, t.school_name, t.title, isDeployed, ...salesIds];
  await pool.query(
    `INSERT INTO school_details (school_key, branch_key, trip_key, school_name, trip_title, tour_type, payment_mode, is_deployed, sales_assigned)
     VALUES ($1, $2, $3, $4, $5, '${t.tour_type}', '${t.payment_mode}', $6, ${idsLiteral})
     ON CONFLICT (school_key, branch_key, trip_key)
     DO UPDATE SET is_deployed = EXCLUDED.is_deployed, sales_assigned = EXCLUDED.sales_assigned,
                   status = CASE WHEN EXCLUDED.is_deployed THEN 'active' ELSE school_details.status END`,
    params,
  );
}

async function staffId(pool, email) {
  const { rows: [r] } = await pool.query("SELECT id FROM login_details WHERE email_normalized = $1 AND role != 'parent'", [email]);
  if (!r) throw new Error(`Staff user ${email} not found`);
  return r.id;
}

const pool = createTestPool();
let h;
let admin;
let salesA;
let salesB;
let tripA; // domestic_none — the configured deployment trip
let tripB; // domestic_payment — a different template, NOT this deployment
let school;
let salesAId;
let salesBId;

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool, staff: { deploymentTemplateKey: "domestic_none" } });
  admin = await h.staffUser({ role: "admin" });
  salesA = await h.staffUser({ email: "sales-a@example.com", role: "sales", name: "Sales A" });
  salesB = await h.staffUser({ email: "sales-b@example.com", role: "sales", name: "Sales B" });
  school = (await admin.as.post("/api/admin/schools", { name: "Delhi Public School" })).body.school;
  tripA = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Jaipur 2027", tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
  tripB = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Goa 2027", tourType: "domestic", paymentMode: "payment", academicYear: "2027-28" })).body.trip;
  salesAId = await staffId(pool, "sales-a@example.com");
  salesBId = await staffId(pool, "sales-b@example.com");
  // tripA is the deployed domestic_none trip; salesA is assigned
  await insertSchoolDetails(pool, tripA, { salesIds: [salesAId], isDeployed: true });
});

afterEach(() => h.close());
after(() => pool.end());

const item = (over = {}) => ({ dayNumber: 1, title: "Arrive in Jaipur", details: "Check in.", ...over });
const items = (who, trip) => who.as.get(`/api/admin/trips/${trip.id}/itinerary`);
const add = (who, trip, body = item()) => who.as.post(`/api/admin/trips/${trip.id}/itinerary`, body);

// ─── Trip list ───────────────────────────────────────────────────────────────

describe("trip list", () => {
  it("assigned Sales user sees the deployed trip", async () => {
    const res = await salesA.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripA.id]);
  });

  it("unassigned Sales user sees an empty trip list", async () => {
    const res = await salesB.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips, []);
  });

  it("when is_deployed is false for the template, trip list is empty even if assigned", async () => {
    await insertSchoolDetails(pool, tripA, { salesIds: [salesAId], isDeployed: false });

    const res = await salesA.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips, []);
  });

  it("a disabled Sales user is denied (401) even if assigned", async () => {
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = 'sales-a@example.com'");
    const res = await salesA.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 401);
  });

  it("unauthenticated request is denied (401)", async () => {
    const res = await h.api.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 401);
  });
});

// ─── Itinerary authorization (assigned user) ─────────────────────────────────

describe("itinerary authorization for assigned Sales user", () => {
  it("assigned Sales user can read the deployed trip's itinerary", async () => {
    const res = await items(salesA, tripA);
    assert.equal(res.status, 200);
  });

  it("assigned Sales user can add an itinerary item to the deployed trip", async () => {
    const res = await add(salesA, tripA);
    assert.equal(res.status, 201);
  });

  it("assigned Sales user can edit an itinerary item on the deployed trip", async () => {
    const added = await add(salesA, tripA);
    assert.equal(added.status, 201);
    const edited = await salesA.as.patch(`/api/admin/trips/${tripA.id}/itinerary/${added.body.item.id}`, { title: "Updated Arrival" });
    assert.equal(edited.status, 200);
  });
});

// ─── Many-to-many assignment ─────────────────────────────────────────────────

describe("many-to-many Sales trip assignment", () => {
  let tripC; // domestic_none — a second deployed trip for assignment tests
  let salesCId;

  beforeEach(async () => {
    // Create a second school and trip; assign both salesA and salesB to it
    const school2 = (await admin.as.post("/api/admin/schools", { name: "Mumbai School" })).body.school;
    tripC = (await admin.as.post(`/api/admin/schools/${school2.id}/trips`, { title: "Shimla 2027", tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
    // tripC: salesA assigned (not deployed — this deployment only has tripA)
    await insertSchoolDetails(pool, tripC, { salesIds: [salesAId, salesBId], isDeployed: false });
  });

  it("Sales user A assigned to trips A and C sees both when queried without deployment scoping", async () => {
    // The env-var deploymentTemplateKey narrows the list to deployed trips only.
    // To test multi-trip assignment without deployment scoping we start a second app instance with no templateKey.
    const h2 = await startApp({ db: pool, staff: {} });
    const salesA2 = await h2.staffSignIn("sales-a@example.com");

    const res = await salesA2.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    const ids = res.body.trips.map((t) => t.id).sort();
    assert.deepEqual(ids, [tripA.id, tripC.id].sort(), "salesA sees both assigned trips");

    await h2.close();
  });

  it("Sales user B assigned only to trip C cannot access trip A (read)", async () => {
    const res = await items(salesB, tripA);
    assert.equal(res.status, 403);
  });

  it("Sales user B assigned only to trip C cannot access trip A (write)", async () => {
    const res = await add(salesB, tripA);
    assert.equal(res.status, 403);
  });

  it("unassigned Sales user cannot access any trip", async () => {
    // Create a third Sales user with no assignments
    await h.makeStaff({ email: "sales-unassigned@example.com", role: "sales", name: "Unassigned" });
    const salesU = await h.staffSignIn("sales-unassigned@example.com");

    const readA = await salesU.as.get(`/api/admin/trips/${tripA.id}/itinerary`);
    assert.equal(readA.status, 403);

    const readC = await salesU.as.get(`/api/admin/trips/${tripC.id}/itinerary`);
    assert.equal(readC.status, 403);

    const list = await salesU.as.get("/api/admin/itinerary/trips");
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.trips, []);
  });

  it("Sales user B assigned to trip C CAN access trip C", async () => {
    const h2 = await startApp({ db: pool, staff: {} });
    const salesB2 = await h2.staffSignIn("sales-b@example.com");

    const res = await salesB2.as.get(`/api/admin/trips/${tripC.id}/itinerary`);
    assert.equal(res.status, 200);

    await h2.close();
  });
});

// ─── Non-Sales and parent access ─────────────────────────────────────────────

describe("non-Sales and parent access to Sales APIs", () => {
  it("parent cookie is rejected by requireStaff (401)", async () => {
    // A parent registers and tries to call the Sales itinerary API
    const { cookie } = await h.signUp("parent@example.com");
    const res = await h.api.get(`/api/admin/trips/${tripA.id}/itinerary`, { cookie });
    assert.equal(res.status, 401);
  });

  it("public registration never creates a Sales account; the account is always a parent", async () => {
    const verificationToken = await h.verifiedToken("newsales@example.com", "registration");
    const reg = await h.api.post("/api/registrations", { ...registrationFields("newsales@example.com"), verificationToken });
    assert.equal(reg.status, 201);
    // Verify the created account is a parent in login_details, not a staff user
    const { rows: staff } = await pool.query("SELECT id FROM login_details WHERE email_normalized = 'newsales@example.com' AND role = 'sales'");
    assert.equal(staff.length, 0, "no sales login_details row was created by registration");
    const { rows: parent } = await pool.query("SELECT id FROM login_details WHERE email_normalized = 'newsales@example.com' AND role = 'parent'");
    assert.equal(parent.length, 1, "a parent login_details row was created");
  });
});

// ─── Deployment scoping (IDOR prevention) ────────────────────────────────────

describe("deployment isolation / IDOR prevention", () => {
  it("a trip not in this deployment is inaccessible (read), even with an active Sales session", async () => {
    // tripB is domestic_payment; salesA is not assigned to it and it is not deployed for domestic_none
    const res = await items(salesA, tripB);
    assert.equal(res.status, 403);
  });

  it("a trip not in this deployment is inaccessible (write)", async () => {
    const res = await add(salesA, tripB);
    assert.equal(res.status, 403);
  });

  it("assigning salesA to tripB does not let them access it via the domestic_none deployment", async () => {
    // salesA is in sales_assigned for tripB, but tripB is NOT is_deployed for domestic_none
    await insertSchoolDetails(pool, tripB, { salesIds: [salesAId], isDeployed: false });
    const res = await items(salesA, tripB);
    assert.equal(res.status, 403, "tripB is not the deployed trip for domestic_none");
  });

  it("a known UUID from another deployment cannot bypass authorization", async () => {
    const tripC = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Kolkata 2027", tourType: "international", paymentMode: "none", academicYear: "2027-28" })).body.trip;
    await insertSchoolDetails(pool, tripC, { salesIds: [salesAId], isDeployed: false });

    const readRes = await items(salesA, tripC);
    assert.equal(readRes.status, 403, "international_none trip not accessible via domestic_none deployment");

    const writeRes = await add(salesA, tripC);
    assert.equal(writeRes.status, 403);
  });

  it("non-existent UUID gives no hint whether a trip exists", async () => {
    const res = await items(salesA, { id: "00000000-0000-4000-8000-000000000000" });
    assert.equal(res.status, 403);
  });

  it("malformed UUID is refused", async () => {
    const res = await items(salesA, { id: "not-a-uuid" });
    assert.equal(res.status, 403);
  });

  it("re-assigning the deployment changes which trip is accessible", async () => {
    // Create tripC (also domestic_none template); assign salesA and deploy it; unset tripA's deployment
    const tripC = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Delhi 2027", tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
    await insertSchoolDetails(pool, tripA, { salesIds: [salesAId], isDeployed: false });
    await insertSchoolDetails(pool, tripC, { salesIds: [salesAId], isDeployed: true });

    const listRes = await salesA.as.get("/api/admin/itinerary/trips");
    assert.equal(listRes.status, 200);
    assert.deepEqual(listRes.body.trips.map((t) => t.id), [tripC.id], "deployment now points to tripC");

    const oldRead = await items(salesA, tripA);
    assert.equal(oldRead.status, 403, "tripA is no longer the deployed trip");

    const newRead = await items(salesA, tripC);
    assert.equal(newRead.status, 200, "tripC is now accessible");
  });
});

// ─── Portal-key-based trip resolution (combined public+staff deployment) ─────

describe("portal-key-based trip resolution (combined public+staff deployment)", () => {
  let h2;
  let salesC;
  let salesCId;
  let tripC;
  let tripD;
  const PORTAL_SECRET = "test-portal-secret-domestic-none";
  const OTHER_SECRET = "test-portal-secret-domestic-payment";

  beforeEach(async () => {
    await resetTables(pool);
    h2 = await startApp({
      db: pool,
      staff: {},
      portalSecrets: { domestic_none: PORTAL_SECRET, domestic_payment: OTHER_SECRET },
    });
    const admin2 = await h2.staffUser({ role: "admin" });
    salesC = await h2.staffUser({ email: "sales-c@example.com", role: "sales", name: "Sales C" });
    salesCId = await staffId(pool, "sales-c@example.com");
    const school2 = (await admin2.as.post("/api/admin/schools", { name: "Portal Key School" })).body.school;
    tripC = (await admin2.as.post(`/api/admin/schools/${school2.id}/trips`, { title: "Jaipur 2027", tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
    tripD = (await admin2.as.post(`/api/admin/schools/${school2.id}/trips`, { title: "Goa 2027", tourType: "domestic", paymentMode: "payment", academicYear: "2027-28" })).body.trip;
    // tripC is the deployed domestic_none trip; salesC is assigned
    await insertSchoolDetails(pool, tripC, { salesIds: [salesCId], isDeployed: true });
  });
  afterEach(() => h2.close());

  const withKey = (secret) => ({ headers: { "x-portal-key": secret } });

  it("Sales resolves the deployment trip via portal key when no deploymentTemplateKey env var is set", async () => {
    const res = await salesC.as.get("/api/admin/itinerary/trips", withKey(PORTAL_SECRET));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripC.id]);
  });

  it("Sales can add an itinerary item using portal-key-based resolution", async () => {
    const res = await salesC.as.post(`/api/admin/trips/${tripC.id}/itinerary`, { dayNumber: 1, title: "Arrive in Jaipur" }, withKey(PORTAL_SECRET));
    assert.equal(res.status, 201);
    assert.equal(res.body.item.title, "Arrive in Jaipur");
  });

  it("Sales can edit an itinerary item using portal-key-based resolution", async () => {
    const added = await salesC.as.post(`/api/admin/trips/${tripC.id}/itinerary`, { dayNumber: 1, title: "Arrive" }, withKey(PORTAL_SECRET));
    assert.equal(added.status, 201);
    const edited = await salesC.as.patch(`/api/admin/trips/${tripC.id}/itinerary/${added.body.item.id}`, { title: "Arrive and check in" }, withKey(PORTAL_SECRET));
    assert.equal(edited.status, 200);
    assert.equal(edited.body.item.title, "Arrive and check in");
  });

  it("a Sales user with no assignment sees the portal's bound trip (and only that) with the correct portal key", async () => {
    // Changed rule: on a verified portal every signed-in Sales user gets that portal's one bound trip, without an assignment.
    await h2.makeStaff({ email: "sales-unassigned@example.com", role: "sales", name: "Unassigned" });
    const salesU = await h2.staffSignIn("sales-unassigned@example.com");
    const res = await salesU.as.get("/api/admin/itinerary/trips", withKey(PORTAL_SECRET));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripC.id]);
    const noKey = await salesU.as.get("/api/admin/itinerary/trips");
    assert.deepEqual(noKey.body.trips, [], "with no verified portal the assignment rule still applies");
  });

  it("assigned Sales user is blocked from a different deployment's trip even with the correct portal key for that trip", async () => {
    // tripD is domestic_payment; salesC is assigned to tripC (domestic_none) only
    await insertSchoolDetails(pool, tripD, { salesIds: [salesCId], isDeployed: true });
    // But the portal key for PORTAL_SECRET maps to domestic_none, not domestic_payment
    const res = await salesC.as.get(`/api/admin/trips/${tripD.id}/itinerary`, withKey(PORTAL_SECRET));
    assert.equal(res.status, 403);
  });

  it("a different portal key (another deployment's secret) cannot see this deployment's trip", async () => {
    const res = await salesC.as.get("/api/admin/itinerary/trips", withKey(OTHER_SECRET));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips, []);
  });

  it("no portal key and no deploymentTemplateKey → assigned trips visible (no portal scoping)", async () => {
    // Without a portal key, the portal filter is off; salesC sees all assigned trips
    const res = await salesC.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripC.id]);
  });

  it("an invalid portal key is treated as no key", async () => {
    const res = await salesC.as.get("/api/admin/itinerary/trips", { headers: { "x-portal-key": "wrong-secret" } });
    assert.equal(res.status, 200);
    // salesC is assigned to tripC; with no valid portal key, the deployment filter is off
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripC.id]);
  });

  it("a parent registered for the trip sees an itinerary item that Sales added via portal key", async () => {
    const admin2 = await h2.staffUser({ role: "admin" });
    await admin2.as.post(`/api/admin/trips/${tripC.id}/status`, { status: "active" });
    await admin2.as.post(`/api/admin/trips/${tripC.id}/public-registration`, { enabled: true });

    const verificationToken = await h2.verifiedToken("parent@example.com", "registration");
    const reg = await h2.api.post("/api/registrations", { ...registrationFields("parent@example.com"), verificationToken, publicTrip: slugsOf(tripC) });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    const cookie = h2.cookieOf(reg);
    const { enrolments } = (await h2.api.get("/api/enrolments", { cookie })).body;
    const enrolmentId = enrolments[0].id;
    await submitEnrolment(h2, { cookie, enrolmentId });

    const added = await salesC.as.post(`/api/admin/trips/${tripC.id}/itinerary`, { dayNumber: 1, title: "Arrive in Jaipur" }, withKey(PORTAL_SECRET));
    assert.equal(added.status, 201);

    const itin = await h2.api.get(`/api/enrolments/${enrolmentId}/itinerary`, { cookie });
    assert.equal(itin.status, 200);
    assert.equal(itin.body.items.length, 1);
    assert.equal(itin.body.items[0].title, "Arrive in Jaipur");
  });
});

// ─── Closed trip ─────────────────────────────────────────────────────────────

describe("closed trip behavior", () => {
  it("a closed trip that is still assigned and deployed is out of reach for Sales, and its itinerary is kept", async () => {
    // Changed rule: a trip bound to a portal is reachable by Sales only while it is active.
    const added = await add(salesA, tripA);
    assert.equal(added.status, 201);

    await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "closed" });

    assert.equal((await items(salesA, tripA)).status, 403);
    assert.deepEqual((await salesA.as.get("/api/admin/itinerary/trips")).body.trips, []);
    const { rows } = await pool.query("SELECT jsonb_array_length(itinerary) AS n FROM school_details WHERE id = $1", [tripA.id]);
    assert.equal(rows[0].n, 1, "nothing was deleted: the itinerary item is still stored");
  });
});
