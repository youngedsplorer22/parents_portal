import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, registrationFields, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";

// Sales are itinerary-only: they may add and edit itinerary items, only for the trip the deployment is configured for
// (portal_deployments). Every other staff route is admin-only. These tests call the API directly, so they prove the
// server refuses, not that a button is hidden.
const pool = createTestPool();
const PORTAL_KEY = "domestic-free-portal-key-0123456789abcdefgh";
let h;
let admin;
let salesA;
let salesB;
let ids; // staff ids by email
let tripA; // the deployment-configured trip (domestic_none)
let tripB; // a different template (domestic_payment) — not configured for this deployment
let school;

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool, staff: { deploymentTemplateKey: "domestic_none" } });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  salesA = await h.staffUser({ email: "sales-a@example.com", role: "sales", name: "Sales A" });
  salesB = await h.staffUser({ email: "sales-b@example.com", role: "sales", name: "Sales B" });
  const staff = (await admin.as.get("/api/admin/staff")).body.staff;
  ids = Object.fromEntries(staff.map((s) => [s.email, s.id]));
  school = (await admin.as.post("/api/admin/schools", { name: "Delhi Public School" })).body.school;
  tripA = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Jaipur 2027", tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
  tripB = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Goa 2027", tourType: "domestic", paymentMode: "payment", academicYear: "2027-28" })).body.trip;
});
afterEach(() => h.close());
after(() => pool.end());

const item = (over = {}) => ({ dayNumber: 1, title: "Arrive in Jaipur", details: "Check in, Amer Fort in the evening.", ...over });
const items = (who, trip) => who.as.get(`/api/admin/trips/${trip.id}/itinerary`);
const add = (who, trip, body = item()) => who.as.post(`/api/admin/trips/${trip.id}/itinerary`, body);
const count = async (table) => {
  if (table === "schools") return (await pool.query("SELECT count(DISTINCT (school_key, branch_key))::int AS n FROM school_details")).rows[0].n;
  if (table === "trips") return (await pool.query("SELECT count(*)::int AS n FROM school_details")).rows[0].n;
  if (table === "parent_registrations") return (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL")).rows[0].n;
  if (table === "trip_enrolments") return (await pool.query("SELECT count(*)::int AS n FROM onboarding_details")).rows[0].n;
  if (table === "trip_itinerary_items") return (await pool.query("SELECT COALESCE(SUM(jsonb_array_length(COALESCE(itinerary, '[]'::jsonb))), 0)::int AS n FROM school_details")).rows[0].n;
  return (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n;
};

describe("Sales may use only the itinerary routes: every other staff address does not exist (404)", () => {
  const refused = () => [
    ["get", "/api/admin/schools"],
    ["post", "/api/admin/schools", { name: "Another School" }],
    ["patch", `/api/admin/schools/${school.id}`, { name: "Renamed" }],
    ["delete", `/api/admin/schools/${school.id}/logo`],
    ["get", "/api/admin/trips"],
    ["get", `/api/admin/trips/${tripA.id}`],
    ["post", `/api/admin/schools/${school.id}/trips`, { title: "New", tourType: "domestic", paymentMode: "none" }],
    ["patch", `/api/admin/trips/${tripA.id}`, { title: "Changed" }],
    ["post", `/api/admin/trips/${tripA.id}/status`, { status: "active" }],
    ["post", `/api/admin/trips/${tripA.id}/public-registration`, { enabled: true }],
    ["get", "/api/admin/audit"],
    ["get", "/api/admin/staff"],
    ["post", "/api/admin/staff", { email: "x@example.com", name: "X" }],
    ["get", "/api/admin/portal-deployments"],
    ["put", "/api/admin/portal-deployments/domestic_none", { tripId: tripA.id }],
  ];
  it("a Sales user gets 404 NOT_FOUND on every one of them (there is no such route), and nothing changes", async () => {
    const countStaff = async () => (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role != 'parent'")).rows[0].n;
    const before = { schools: await count("schools"), trips: await count("trips"), staff: await countStaff() };
    for (const [method, path, body] of refused()) {
      const res = await salesA.as[method === "delete" ? "del" : method](path, body);
      assert.equal(res.status, 404, `${method} ${path} -> ${res.status} ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, "NOT_FOUND");
    }
    assert.deepEqual(before, { schools: await count("schools"), trips: await count("trips"), staff: await countStaff() });
    const [t] = (await pool.query("SELECT trip_title AS title, status, public_registration FROM school_details WHERE id = $1", [tripA.id])).rows;
    assert.deepEqual(t, { title: "Jaipur 2027", status: "draft", public_registration: false });
  });

  it("the developer (the test fixture) can still do all of it through the same services", async () => {
    assert.equal((await admin.as.get("/api/admin/schools")).status, 200);
    assert.equal((await admin.as.get("/api/admin/trips")).status, 200);
    assert.equal((await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "active" })).status, 200);
    assert.equal((await admin.as.get("/api/admin/audit")).status, 200);
    assert.equal((await admin.as.get("/api/admin/staff")).status, 200);
  });

  it("without a login every itinerary route is 401", async () => {
    for (const [method, path, body] of [["get", "/api/admin/itinerary/trips"], ["get", `/api/admin/trips/${tripA.id}/itinerary`], ["post", `/api/admin/trips/${tripA.id}/itinerary`, item()]]) {
      assert.equal((await h.api[method](path, body)).status, 401, `${method} ${path}`);
    }
  });
});

describe("Sales reach only the deployment-configured trip", () => {
  beforeEach(async () => {
    // Both Sales users are explicitly assigned to tripA; this is the new many-to-many authorization model.
    await syncSchoolDetails(pool, tripA.id, { isDeployed: true, salesIds: [ids["sales-a@example.com"], ids["sales-b@example.com"]] });
  });

  it("lists the deployment-configured trip, with just what an itinerary editor needs; both assigned Sales users see it", async () => {
    const res = await salesA.as.get("/api/admin/itinerary/trips");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.trips.map((t) => t.id), [tripA.id]);
    assert.deepEqual(Object.keys(res.body.trips[0]).sort(), ["academicYear", "destination", "id", "itineraryCount", "schoolBranch", "schoolName", "status", "title", "tourType"]);
    assert.deepEqual((await salesB.as.get("/api/admin/itinerary/trips")).body.trips.map((t) => t.id), [tripA.id], "salesB also sees the trip because they are explicitly assigned");
  });

  it("403 on a trip not configured for this deployment, and a trip that does not exist looks the same", async () => {
    const own = (await add(salesA, tripA)).body.item;
    // salesB is assigned to tripA and can access it
    assert.equal((await items(salesB, tripA)).status, 200, "salesB can access tripA because they are assigned");
    // tripB is domestic_payment — a different deployment, inaccessible (and unassigned)
    assert.equal((await items(salesA, tripB)).status, 403, "trip not deployed and unassigned");
    assert.equal((await add(salesA, tripB)).status, 403);
    assert.equal((await items(salesA, { id: "00000000-0000-4000-8000-000000000000" })).status, 403, "unknown id: no hint whether a trip exists");
    assert.equal((await items(salesA, { id: "not-a-uuid" })).status, 403);
    assert.equal((await pool.query("SELECT item->>'title' AS title FROM school_details, jsonb_array_elements(COALESCE(itinerary,'[]'::jsonb)) AS item WHERE id = $1 AND item->>'id' = $2", [tripA.id, own.id])).rows[0].title, "Arrive in Jaipur");
  });

});

describe("itinerary items", () => {
  beforeEach(async () => {
    await syncSchoolDetails(pool, tripA.id, { isDeployed: true, salesIds: [ids["sales-a@example.com"], ids["sales-b@example.com"]] });
  });

  it("Sales add and edit items on the deployment-configured trip, in day order, with the author and times recorded", async () => {
    const a = await add(salesA, tripA, item({ dayNumber: 2, title: "Pushkar" }));
    const b = await add(salesA, tripA, item({ dayNumber: 1, title: "Arrive", position: 0 }));
    assert.equal(a.status, 201, JSON.stringify(a.body));
    assert.match(a.body.item.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(Object.keys(a.body.item).sort(), ["createdAt", "dayNumber", "details", "id", "position", "title", "tripId", "updatedAt"]);
    const list = (await items(salesA, tripA)).body.items;
    assert.deepEqual(list.map((i) => i.title), ["Arrive", "Pushkar"]);
    const edited = await salesA.as.patch(`/api/admin/trips/${tripA.id}/itinerary/${a.body.item.id}`, { title: "Pushkar camel fair", details: null });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(edited.body.item.title, "Pushkar camel fair");
    assert.equal(edited.body.item.details, null);
    assert.equal(edited.body.item.dayNumber, 2, "fields not sent are kept");
    const [row] = (await pool.query("SELECT item->>'created_by_login_id' AS created_by, item->>'updated_by_login_id' AS updated_by FROM school_details, jsonb_array_elements(COALESCE(itinerary,'[]'::jsonb)) AS item WHERE id = $1 AND item->>'id' = $2", [tripA.id, a.body.item.id])).rows;
    assert.equal(row.created_by, ids["sales-a@example.com"]);
    assert.equal(row.updated_by, ids["sales-a@example.com"]);
    assert.equal(b.status, 201);
  });

  it("validates input on the server: bad days, empty or long titles, control characters, unknown or smuggled fields", async () => {
    const bad = [
      item({ dayNumber: 0 }), item({ dayNumber: 367 }), item({ dayNumber: 1.5 }), item({ dayNumber: "1" }), item({ dayNumber: undefined }),
      item({ title: "" }), item({ title: "   " }), item({ title: "x".repeat(201) }), item({ title: "bad\u0000title" }), item({ title: { a: 1 } }),
      item({ details: "x".repeat(2001) }), item({ position: -1 }), item({ position: 1000 }),
      item({ tripId: tripB.id }), item({ id: "00000000-0000-4000-8000-000000000000" }), item({ createdBy: ids["sales-b@example.com"] }), item({ status: "active" }),
    ];
    for (const body of bad) {
      const res = await add(salesA, tripA, body);
      assert.equal(res.status, 400, JSON.stringify(body).slice(0, 80));
      assert.equal(res.body.error.code, "VALIDATION_ERROR");
    }
    assert.equal(await count("trip_itinerary_items"), 0);
    const ok = (await add(salesA, tripA)).body.item;
    for (const patch of [{}, { dayNumber: 0 }, { tripId: tripB.id }, { title: "" }, { updatedBy: "x" }]) {
      assert.equal((await salesA.as.patch(`/api/admin/trips/${tripA.id}/itinerary/${ok.id}`, patch)).status, 400, JSON.stringify(patch));
    }
  });

  it("an item is reachable only through its own trip: a Sales user cannot edit trip B's item through trip A's URL", async () => {
    // Insert an item directly into tripB's itinerary JSONB (tripB is not the deployment-configured trip, so its items cannot be touched via API)
    const { rows: [{ uuid: itemId }] } = await pool.query("SELECT gen_random_uuid()::text AS uuid");
    await pool.query(
      `UPDATE school_details SET itinerary = COALESCE(itinerary, '[]'::jsonb) || $2::jsonb, updated_at = clock_timestamp() WHERE id = $1`,
      [tripB.id, JSON.stringify([{ id: itemId, day_number: 1, title: "Arrive in Jaipur", position: 0, details: null, created_by_login_id: null, updated_by_login_id: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }])],
    );
    const other = { id: itemId };
    const res = await salesA.as.patch(`/api/admin/trips/${tripA.id}/itinerary/${other.id}`, { title: "Cross-trip edit" });
    assert.equal(res.status, 404);
    assert.equal((await pool.query("SELECT item->>'title' AS title FROM school_details, jsonb_array_elements(COALESCE(itinerary,'[]'::jsonb)) AS item WHERE id = $1 AND item->>'id' = $2", [tripB.id, other.id])).rows[0].title, "Arrive in Jaipur");
    assert.equal((await salesA.as.patch(`/api/admin/trips/${tripA.id}/itinerary/not-a-uuid`, { title: "x" })).status, 404);
  });

  it("an item can be deleted only by Sales assigned to that trip (or an admin); everyone else is refused and nothing is removed", async () => {
    const it1 = (await add(salesA, tripA)).body.item;
    const stranger = await h.staffUser({ email: "sales-stranger@example.com", role: "sales", name: "Stranger" });
    assert.equal((await stranger.as.del(`/api/admin/trips/${tripA.id}/itinerary/${it1.id}`)).status, 403);
    assert.equal(await count("trip_itinerary_items"), 1);
    assert.equal((await salesA.as.del(`/api/admin/trips/${tripA.id}/itinerary/${it1.id}`)).status, 204);
    assert.equal(await count("trip_itinerary_items"), 0);
  });

  it("a closed trip keeps its itinerary stored, but Sales can no longer reach it", async () => {
    // Changed rule: a trip bound to a portal is reachable by Sales only while it is active.
    await add(salesA, tripA);
    await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "closed" });
    assert.equal((await items(salesA, tripA)).status, 403);
    const { rows } = await pool.query("SELECT jsonb_array_length(itinerary) AS n FROM school_details WHERE id = $1", [tripA.id]);
    assert.equal(rows[0].n, 1, "nothing was deleted");
  });

  it("Sales never receive registration, form, PDF or parent data from any itinerary response", async () => {
    await add(salesA, tripA);
    const text = JSON.stringify([(await items(salesA, tripA)).body, (await salesA.as.get("/api/admin/itinerary/trips")).body]);
    assert.doesNotMatch(text, /email|phone|passport|pan|allerg|pdf|registration/i);
  });

  it("a cross-site request is refused", async () => {
    const res = await h.api.post(`/api/admin/trips/${tripA.id}/itinerary`, item(), { cookie: salesA.cookie, headers: { origin: "https://evil.example" } });
    assert.equal(res.status, 403);
    assert.equal(await count("trip_itinerary_items"), 0);
  });
});

describe("Sales accounts come only from the admin's list (nothing a visitor does can create one)", () => {
  it("an email that is not on the list cannot sign in, and cannot set a password to get on it", async () => {
    const login = await h.api.post("/api/admin/auth/login", { email: "stranger@example.com", password: "Whatever-pass-1!" });
    assert.equal(login.status, 401);
    const countStaff2 = async () => (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role != 'parent'")).rows[0].n;
    const before = await countStaff2();
    await h.api.post("/api/admin/auth/password/request", { email: "stranger@example.com" });
    const confirm = await h.api.post("/api/admin/auth/password/confirm", { email: "stranger@example.com", verificationToken: "x".repeat(43), password: "Brand-new-pass-12!", confirmPassword: "Brand-new-pass-12!" });
    assert.ok(confirm.status >= 400);
    assert.equal(await countStaff2(), before);
  });

  it("registering as a parent with that email gives no staff access", async () => {
    const verificationToken = await h.verifiedToken("stranger@example.com", "registration");
    await h.api.post("/api/registrations", { ...registrationFields("stranger@example.com", { role: "Teacher" }), verificationToken });
    assert.equal((await h.api.get("/api/admin/itinerary/trips")).status, 401);
    assert.equal((await h.api.post("/api/admin/auth/login", { email: "stranger@example.com", password: "Whatever-pass-1!" })).status, 401);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role NOT IN ('parent', 'system')")).rows[0].n, 2);
  });

  it("the admin's staff API can create only Sales accounts, never an admin", async () => {
    const res = await admin.as.post("/api/admin/staff", { email: "new-sales@company.example", name: "New Sales", role: "admin" });
    assert.equal(res.status, 400);
    const ok = await admin.as.post("/api/admin/staff", { email: "New-Sales@Company.example", name: "New Sales" });
    assert.equal(ok.status, 201, JSON.stringify(ok.body));
    assert.equal(ok.body.staff.role, "sales");
    assert.equal(ok.body.staff.email, "new-sales@company.example", "approval is for the exact address, any domain");
  });
});

describe("portal bindings: a template accepts new registrations only for the trip deployed on it", () => {
  const publish = async (trip) => {
    await admin.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  };
  const bind = (key, trip, who = admin) => who.as.put(`/api/admin/portal-deployments/${key}`, { tripId: trip.id });
  const join = (trip) => { const w = slugsOf(trip); return h.api.get(`/api/join/${w.school}/${w.branch}/${w.trip}`); };
  const register = async (email, trip) => {
    const verificationToken = await h.verifiedToken(email, "registration");
    return h.api.post("/api/registrations", { ...registrationFields(email), verificationToken, publicTrip: slugsOf(trip) }, { headers: { "x-portal-key": PORTAL_KEY } });
  };
  // As in production: bindings are required, and a registration is accepted only from the portal that owns the trip's template.
  const strict = async () => {
    await h.close();
    h = await startApp({ db: pool, staff: { requireBinding: true }, portalSecrets: { domestic_none: PORTAL_KEY } });
    admin = await h.staffUser({ email: "admin-bind@example.com", role: "admin" });
  };
  let second;
  beforeEach(async () => {
    second = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: "Udaipur 2027", tourType: "domestic", paymentMode: "none" })).body.trip;
  });

  it("without a binding, nothing changes: an open trip takes registrations (existing behaviour)", async () => {
    await publish(tripA);
    assert.equal((await register("a@example.com", tripA)).status, 201);
  });

  it("with a binding, only the bound trip takes registrations; an older open trip of the same template is closed to them", async () => {
    await strict();
    await publish(tripA);
    await publish(second);
    assert.equal((await bind("domestic_none", second)).status, 200);
    const old = await register("old@example.com", tripA);
    assert.equal(old.status, 409);
    assert.equal(old.body.error.code, "TRIP_NOT_OPEN");
    assert.equal((await register("new@example.com", second)).status, 201);
  });

  it("binding closes the previous trip of that template and switches its public page off; no record is deleted", async () => {
    await publish(tripA);
    const reg = await register("early@example.com", tripA);
    assert.equal(reg.status, 201);
    const before = { regs: await count("parent_registrations"), enrol: await count("trip_enrolments"), trips: await count("trips"), schools: await count("schools") };
    assert.equal((await bind("domestic_none", tripA)).status, 200);
    assert.equal((await bind("domestic_none", second)).status, 200);
    const [old] = (await pool.query("SELECT status, public_registration FROM school_details WHERE id = $1", [tripA.id])).rows;
    assert.deepEqual(old, { status: "closed", public_registration: false });
    assert.deepEqual(before, { regs: await count("parent_registrations"), enrol: await count("trip_enrolments"), trips: await count("trips"), schools: await count("schools") });
    assert.equal((await join(tripA)).status, 404, "its public page is off: the one generic 'not available' answer");
  });

  it("a visitor's request cannot pick another trip: words of an unbound trip of the template are refused, not redirected", async () => {
    await strict();
    await publish(tripA);
    await publish(second);
    await bind("domestic_none", second);
    const res = await register("sneaky@example.com", tripA);
    assert.ok([404, 409].includes(res.status));
    assert.equal((await pool.query("SELECT count(*)::int n FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL AND email_normalized = 'sneaky@example.com'")).rows[0].n, 0);
  });

  it("when the template moves to another school's trip, an already registered parent's record is kept but they lose all access to it", async () => {
    await publish(tripA);
    await bind("domestic_none", tripA);
    const reg = await register("keeper@example.com", tripA);
    assert.equal(reg.status, 201);
    const cookie = h.cookieOf(reg);
    const before = await h.api.get("/api/enrolments", { cookie });
    assert.match(JSON.stringify(before.body), /Jaipur 2027/, "while the trip is the bound one the parent sees it");
    await bind("domestic_none", second);
    const mine = await h.api.get("/api/enrolments", { cookie });
    assert.equal(mine.status, 200, JSON.stringify(mine.body));
    assert.deepEqual(mine.body.enrolments, [], "the closed trip is no longer listed");
    assert.doesNotMatch(JSON.stringify(mine.body), /Jaipur|Udaipur/);
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM onboarding_details od JOIN login_details ld ON ld.id = od.login_id WHERE ld.email_normalized = 'keeper@example.com'");
    assert.equal(rows[0].n, 1, "the registration record is kept for history");
  });

  it("validation: the trip must be of that template, and not archived; only a known template key; only an admin; trips can't be bound twice", async () => {
    assert.equal((await bind("domestic_payment", tripA)).status, 400, "tripA is domestic_none");
    assert.equal((await bind("domestic_none", tripB)).status, 400, "tripB is domestic_payment");
    assert.equal((await bind("not_a_template", tripA)).status, 400);
    assert.equal((await admin.as.put("/api/admin/portal-deployments/domestic_none", { tripId: "00000000-0000-4000-8000-000000000000" })).status, 404);
    assert.equal((await admin.as.put("/api/admin/portal-deployments/domestic_none", { tripId: tripA.id, extra: 1 })).status, 400);
    await admin.as.post(`/api/admin/trips/${second.id}/status`, { status: "archived" });
    assert.equal((await bind("domestic_none", second)).status, 409);
    const list = (await admin.as.get("/api/admin/portal-deployments")).body.deployments;
    assert.deepEqual(list, []);
  });

  it("the public page of a trip that is not the bound one is the generic 404 (closed trips too); only the bound trip is shown", async () => {
    await strict();
    await publish(tripA);
    await publish(second);
    await bind("domestic_none", second);
    const asPortal = (trip) => { const w = slugsOf(trip); return h.api.get(`/api/join/${w.school}/${w.branch}/${w.trip}`, { headers: { "x-portal-key": PORTAL_KEY } }); };
    assert.equal((await asPortal(tripA)).status, 404);
    assert.equal((await asPortal(second)).body.registrationOpen, true);
  });

});

describe("PORTAL_BINDING_REQUIRED: production can refuse any template that has no binding yet", () => {
  it("when required, an unbound template accepts nobody", async () => {
    await h.close();
    h = await startApp({ db: pool, staff: { requireBinding: true }, portalSecrets: { domestic_none: PORTAL_KEY } });
    admin = await h.staffUser({ email: "admin2@example.com", role: "admin" });
    await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${tripA.id}/public-registration`, { enabled: true });
    const w = slugsOf(tripA);
    const keyed = { headers: { "x-portal-key": PORTAL_KEY } };
    assert.equal((await h.api.get(`/api/join/${w.school}/${w.branch}/${w.trip}`, keyed)).status, 404, "unbound: the generic 404");
    const verificationToken = await h.verifiedToken("req@example.com", "registration");
    const res = await h.api.post("/api/registrations", { ...registrationFields("req@example.com"), verificationToken, publicTrip: w });
    assert.equal(res.status, 409);
    await admin.as.put("/api/admin/portal-deployments/domestic_none", { tripId: tripA.id });
    assert.equal((await h.api.get(`/api/join/${w.school}/${w.branch}/${w.trip}`, keyed)).body.registrationOpen, true);
    assert.equal((await h.api.get(`/api/join/${w.school}/${w.branch}/${w.trip}`)).status, 404, "no portal key: nothing is shown");
    const noKey = await h.api.post("/api/registrations", { ...registrationFields("req3@example.com"), verificationToken: await h.verifiedToken("req3@example.com", "registration"), publicTrip: w });
    assert.equal(noKey.status, 409, "bound, but a request with no portal key is not from a portal");
    const ok = await h.api.post("/api/registrations", { ...registrationFields("req2@example.com"), verificationToken: await h.verifiedToken("req2@example.com", "registration"), publicTrip: w }, { headers: { "x-portal-key": PORTAL_KEY } });
    assert.equal(ok.status, 201);
  });

  it("when required, a sign-up with no trip at all is refused too (it would belong to no school), and nothing is created", async () => {
    await h.close();
    h = await startApp({ db: pool, staff: { requireBinding: true } });
    const before = (await pool.query("SELECT count(*)::int n FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL")).rows[0].n;
    const verificationToken = await h.verifiedToken("tripless@example.com", "registration");
    const res = await h.api.post("/api/registrations", { ...registrationFields("tripless@example.com"), verificationToken });
    assert.equal(res.status, 400);
    assert.equal(res.body.error.code, "TRIP_REQUIRED");
    assert.equal((await pool.query("SELECT count(*)::int n FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL")).rows[0].n, before);
  });
});
