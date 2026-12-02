import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { safeDetails } from "../src/modules/staff/audit.js";
import { STAFF_PASSWORD, startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

const pool = createTestPool();
let h;
let admin;
let sales;
beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin", name: "Alex Admin" });
  sales = await h.staffUser({ email: "sales@example.com", role: "sales", name: "Sam Sales" });
});
afterEach(() => h.close());
after(() => pool.end());

const school = async (as = admin.as, name = "Greenfield Public School") => (await as.post("/api/admin/schools", { name })).body.school;
const TRIP = { title: "Winter Trip", tourType: "domestic", destination: "Manali", paymentMode: "none" };
const trip = async (schoolId, over = {}, as = admin.as) => (await as.post(`/api/admin/schools/${schoolId}/trips`, { ...TRIP, ...over })).body.trip;
// audit_log table removed (migration 034); events go to stdout only. Helper returns [] for compatibility.
const audit = async () => [];
const NIL = "00000000-0000-4000-8000-000000000000";

describe("schools", () => {
  it("creates and lists schools, with the staff member recorded", async () => {
    const res = await admin.as.post("/api/admin/schools", { name: "  Greenfield   Public School " });
    assert.equal(res.status, 201);
    assert.equal(res.body.school.name, "Greenfield Public School", "trimmed and whitespace-collapsed");
    assert.equal(res.body.school.status, "active");
    // Schools appear in the list only after their first trip is created (3-table design: no separate schools table).
    const listBefore = await admin.as.get("/api/admin/schools");
    assert.deepEqual(listBefore.body.schools.map((s) => s.name), []);
    await trip(res.body.school.id);
    const list = await admin.as.get("/api/admin/schools");
    assert.deepEqual(list.body.schools.map((s) => s.name), ["Greenfield Public School"]);
    assert.equal((await sales.as.get("/api/admin/schools")).status, 404, "a salesperson has no schools route");
    assert.equal(list.body.schools[0].tripCount, 1);
  });

  it("rejects a duplicate name regardless of case and spacing", async () => {
    await school();
    for (const name of ["greenfield public school", "GREENFIELD   PUBLIC SCHOOL", " Greenfield Public School "]) {
      const res = await admin.as.post("/api/admin/schools", { name });
      assert.equal(res.status, 409, name);
      assert.equal(res.body.error.code, "SCHOOL_EXISTS");
    }
  });

  it("two simultaneous creations of the same name: one wins", async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => admin.as.post("/api/admin/schools", { name: "Race School" })));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 409).length, 4);
  });

  it("validates the name and refuses unknown fields", async () => {
    for (const body of [{}, { name: "" }, { name: "   " }, { name: "x".repeat(151) }, { name: "Bad\u0000Name" }, { name: 5 }, { name: "Ok", status: "archived" }, { name: "Ok", id: NIL }]) {
      const res = await admin.as.post("/api/admin/schools", body);
      assert.equal(res.status, 400, JSON.stringify(body));
    }
  });

  it("only the developer's fixture may rename; sales gets 404; unknown id returns 404", async () => {
    const s = await school();
    await trip(s.id); // school only appears in DB after first trip (3-table design)
    assert.equal((await sales.as.patch(`/api/admin/schools/${s.id}`, { name: "Renamed" })).status, 404);
    const renamed = await admin.as.patch(`/api/admin/schools/${s.id}`, { name: "Renamed School" });
    assert.equal(renamed.body.school.name, "Renamed School");
    assert.equal(renamed.body.school.status, "active");
    assert.equal((await admin.as.get("/api/admin/schools")).body.schools.length, 1);
    assert.equal((await admin.as.patch(`/api/admin/schools/${NIL}`, { name: "Nope" })).status, 404);
    assert.equal((await admin.as.patch(`/api/admin/schools/not-a-uuid`, { name: "Nope" })).status, 404);
  });

  it("renaming onto another school's name is refused", async () => {
    const a = await school(admin.as, "School A");
    await trip(a.id); // school must have a trip to appear in DB
    const b = await school(admin.as, "School B");
    await trip(b.id);
    assert.equal((await admin.as.patch(`/api/admin/schools/${a.id}`, { name: "school b" })).status, 409);
  });
});

describe("trips", () => {
  let s;
  beforeEach(async () => {
    s = await school();
  });

  it("creates a draft trip and derives the template from tour type + payment mode", async () => {
    const expected = {
      "domestic/none": "domestic_none", "domestic/payment": "domestic_payment",
      "international/none": "international_none", "international/payment": "international_payment",
    };
    for (const [combo, key] of Object.entries(expected)) {
      const [tourType, paymentMode] = combo.split("/");
      const t = await trip(s.id, { tourType, paymentMode, title: `T ${combo}` });
      assert.equal(t.status, "draft");
      assert.equal(t.templateKey, key);
      assert.equal(t.schoolName, "Greenfield Public School");
    }
    assert.equal((await admin.as.get(`/api/admin/trips?schoolId=${s.id}`)).body.trips.length, 4, "one school, many trips");
  });

  it("never accepts a status, template or school from the body", async () => {
    for (const extra of [{ status: "active" }, { templateKey: "domestic_none" }, { template_key: "x" }, { schoolId: NIL }, { createdBy: NIL }]) {
      const res = await admin.as.post(`/api/admin/schools/${s.id}/trips`, { ...TRIP, ...extra });
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
  });

  it("validates the fields", async () => {
    const bad = [
      { title: "" }, { title: "x".repeat(151) }, { tourType: "abroad" }, { tourType: undefined }, { paymentMode: "card" }, { paymentMode: undefined },
      { destination: "x".repeat(101) }, { destination: "Ba\u0007d" }, { opensAt: "tomorrow" }, { closesAt: 12 },
      { opensAt: "2030-02-01T00:00:00Z", closesAt: "2030-01-01T00:00:00Z" }, { opensAt: "2030-01-01T00:00:00Z", closesAt: "2030-01-01T00:00:00Z" },
    ];
    for (const over of bad) {
      const res = await admin.as.post(`/api/admin/schools/${s.id}/trips`, { ...TRIP, ...over });
      assert.equal(res.status, 400, JSON.stringify(over));
    }
    const ok = await admin.as.post(`/api/admin/schools/${s.id}/trips`, { title: "No dest", tourType: "international", paymentMode: "payment", opensAt: "2030-01-01T00:00:00Z", closesAt: "2030-02-01T00:00:00Z" });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.trip.destination, null);
  });

  it("unknown school or id: 404", async () => {
    assert.equal((await admin.as.post(`/api/admin/schools/${NIL}/trips`, TRIP)).status, 404);
    assert.equal((await admin.as.get(`/api/admin/trips/${NIL}`)).status, 404);
    assert.equal((await admin.as.get(`/api/admin/trips/xyz`)).status, 404);
    assert.equal((await admin.as.get(`/api/admin/trips?schoolId=xyz`)).status, 404);
  });

  it("edits fields; tour type and payment mode only while a draft", async () => {
    const t = await trip(s.id);
    const ok = await admin.as.patch(`/api/admin/trips/${t.id}`, { title: "Renamed", destination: null, paymentMode: "payment" });
    assert.equal(ok.body.trip.title, "Renamed");
    assert.equal(ok.body.trip.destination, null);
    assert.equal(ok.body.trip.templateKey, "domestic_payment");

    await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "active" });
    const locked = await admin.as.patch(`/api/admin/trips/${t.id}`, { tourType: "international" });
    assert.equal(locked.status, 409);
    assert.equal(locked.body.error.code, "TRIP_LOCKED");
    assert.equal((await admin.as.patch(`/api/admin/trips/${t.id}`, { tourType: "domestic", title: "Still fine" })).status, 200, "same value is not a change");
    assert.equal((await admin.as.patch(`/api/admin/trips/${t.id}`, { templateKey: "x" })).status, 400);
    assert.equal((await admin.as.patch(`/api/admin/trips/${t.id}`, {})).status, 400);
    assert.equal((await admin.as.patch(`/api/admin/trips/${t.id}`, { opensAt: "2031-01-01T00:00:00Z", closesAt: "2030-01-01T00:00:00Z" })).status, 400);
  });

  it("status changes follow the rules; every status change is the admin's (a salesperson gets 404)", async () => {
    const own = await school(admin.as, "Admin Own School");
    const t = await trip(own.id, {}, admin.as);
    const change = (as, status) => as.post(`/api/admin/trips/${t.id}/status`, { status });
    for (const status of ["active", "closed", "archived", "bogus"]) assert.equal((await change(sales.as, status)).status, 404, `sales ${status}`);
    assert.equal((await change(admin.as, "closed")).status, 409, "a draft can't be closed");
    assert.equal((await change(admin.as, "bogus")).status, 400);
    assert.equal((await change(admin.as, "active")).body.trip.status, "active");
    assert.equal((await change(admin.as, "closed")).body.trip.status, "closed");
    assert.equal((await change(admin.as, "active")).body.trip.status, "active", "admin can reopen");
    assert.equal((await change(admin.as, "closed")).status, 200);
    assert.equal((await change(admin.as, "archived")).body.trip.status, "archived");
    for (const status of ["draft", "active", "closed"]) assert.equal((await change(admin.as, status)).status, 409, `archived -> ${status}`);
    assert.equal((await admin.as.patch(`/api/admin/trips/${t.id}`, { title: "x" })).status, 409, "archived is read-only");
  });

});

describe("public registration page (staff view)", () => {
  let t;
  beforeEach(async () => {
    const s = await school(admin.as);
    t = await trip(s.id, {}, admin.as);
  });
  const setPublic = (enabled, as = admin.as, id = t.id) => as.post(`/api/admin/trips/${id}/public-registration`, { enabled });

  it("every trip carries its fixed address words, the public flag (off) and the token-free address", async () => {
    assert.equal(t.slug, "winter-trip");
    assert.equal(t.publicRegistration, false);
    assert.equal(t.publicPath, "/join/greenfield-public-school/main/winter-trip");
    assert.equal(t.publicUrl, "https://parents.example.test/join/greenfield-public-school/main/winter-trip");
    const listed = (await admin.as.get("/api/admin/trips")).body.trips[0];
    assert.equal(listed.publicPath, t.publicPath);
    assert.equal("activeLinkCount" in listed, false);
  });

  it("schools carry their fixed address words", async () => {
    const list = (await admin.as.get("/api/admin/schools")).body.schools;
    assert.deepEqual([list[0].slug, list[0].branchSlug], ["greenfield-public-school", "main"]);
  });

  it("trips created at the same moment with the same title still get distinct words", async () => {
    const s2 = await school(admin.as, "Parallel School");
    const made = await Promise.all(Array.from({ length: 5 }, () => trip(s2.id)));
    assert.deepEqual(made.map((x) => x.slug).sort(), ["winter-trip", "winter-trip-2", "winter-trip-3", "winter-trip-4", "winter-trip-5"]);
  });

  it("a title with no letters or digits still gets a valid word", async () => {
    const x = await trip(t.schoolId, { title: "!!!" });
    assert.equal(x.slug, "trip");
  });

  it("switching it on or off never touches status or payment", async () => {
    await setPublic(true);
    await setPublic(false);
    const now = (await admin.as.get(`/api/admin/trips/${t.id}`)).body.trip;
    assert.deepEqual([now.status, now.paymentMode], ["draft", "none"]);
  });

  it("refuses archived and unknown trips", async () => {
    await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "archived" });
    const res = await setPublic(true);
    assert.equal(res.status, 409);
    assert.equal((await setPublic(true, admin.as, NIL)).status, 404);
  });
});

describe("audit trail", () => {
  // audit_log table removed (migration 034); events go to stdout only. The /api/admin/audit endpoint returns [].
  it("the audit endpoint is admin-only (sales gets 404); admin gets an empty list since audit_log was removed", async () => {
    const s = await school(admin.as);
    await trip(s.id, {}, admin.as);

    assert.equal((await sales.as.get("/api/admin/audit")).status, 404);
    const res = await admin.as.get("/api/admin/audit");
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.entries, []);
  });

  it("safeDetails drops secret-looking keys and non-plain values", () => {
    assert.deepEqual(
      safeDetails({ name: "x", token: "t", linkToken: "t", password: "p", sessionCookie: "c", tokenHash: "h", authorization: "a", nested: { a: 1 }, list: [1], n: 3, ok: true, none: null, undef: undefined }),
      { name: "x", n: 3, ok: true, none: null },
    );
    assert.equal(safeDetails({ long: "x".repeat(500) }).long.length, 200);
  });
});
