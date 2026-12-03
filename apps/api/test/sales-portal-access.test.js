import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { startFakeDrive } from "./fake-drive.js";
import { createTestPool, resetTables, syncSchoolDetails } from "./helpers.js";

// Access rule for Sales on a public portal. Each portal serves ONE bound trip. Every active Sales account may use that trip (its
// details, school logo, itinerary and documents) on that portal, with no per-trip assignment, and nothing else: not another
// portal's trip, not an unbound or replaced trip, and nothing at all without a verified portal key (then only assigned trips).
const pool = createTestPool();
let h;
let drive;
let dev;
let sales; // five active Sales accounts
const salesIds = [];

const KEYS = { domestic_none: "key-domestic-none", domestic_payment: "key-domestic-payment", international_none: "key-intl-none", international_payment: "key-intl-payment" };
const SHAPE = { domestic_none: ["domestic", "none"], domestic_payment: ["domestic", "payment"], international_none: ["international", "none"], international_payment: ["international", "payment"] };
const PDF = Buffer.from("%PDF-1.4 fake pdf bytes");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0xa1)]);
const as = (key, extra = {}) => ({ headers: { "x-portal-key": key, ...extra } });
const raw = (key, type) => ({ raw: true, headers: { "x-portal-key": key, "content-type": type } });
const bound = {}; // template key -> trip
let schoolN = 0;

async function makeTrip(templateKey, title, { deployed = true } = {}) {
  const [tourType, paymentMode] = SHAPE[templateKey];
  const school = (await dev.as.post("/api/admin/schools", { name: `Test School ${++schoolN}`, branch: "Main City" })).body.school;
  const trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title, tourType, paymentMode, destination: "Somewhere", academicYear: "2027-28" })).body.trip;
  assert.equal(trip.templateKey, templateKey);
  await syncSchoolDetails(pool, trip.id, { isDeployed: deployed, salesIds: [] }); // NOTE: nobody is assigned
  return trip;
}
const item = { dayNumber: 1, title: "Arrive", details: "Check in." };
const listTrips = (who, key) => who.as.get("/api/admin/itinerary/trips", key ? as(key) : undefined);
const readItin = (who, trip, key) => who.as.get(`/api/admin/trips/${trip.id}/itinerary`, key ? as(key) : undefined);
const addItin = (who, trip, key) => who.as.post(`/api/admin/trips/${trip.id}/itinerary`, item, key ? as(key) : undefined);
const listDocs = (who, trip, key) => who.as.get(`/api/admin/trips/${trip.id}/documents`, key ? as(key) : undefined);
const upDoc = (who, trip, key) => who.as.post(`/api/admin/trips/${trip.id}/documents?type=itinerary&name=itin.pdf`, PDF, raw(key, "application/pdf"));
const upLogo = (who, trip, key) => who.as.put(`/api/admin/trips/${trip.id}/school-logo`, PNG, raw(key, "image/png"));
const getLogo = (who, trip, key) => who.as.get(`/api/admin/trips/${trip.id}/school-logo`, key ? as(key) : undefined);

beforeEach(async () => {
  await resetTables(pool);
  drive = await startFakeDrive();
  h = await startApp({ db: pool, drive, portalSecrets: KEYS });
  dev = await h.staffUser({ role: "admin" }); // test-only fixture standing in for the developer CLI
  sales = [];
  salesIds.length = 0;
  for (let i = 1; i <= 5; i++) {
    const email = `sales${i}@example.com`;
    sales.push(await h.staffUser({ email, role: "sales", name: `Sales ${i}` }));
    salesIds.push((await pool.query("SELECT id FROM login_details WHERE email_normalized = $1", [email])).rows[0].id);
  }
  for (const k of Object.keys(KEYS)) bound[k] = await makeTrip(k, `Bound ${k} 2027`);
});
afterEach(async () => {
  await drive.close();
  await h.close();
});
after(() => pool.end());

describe("every active Sales account gets each portal's one bound trip, with no assignment", () => {
  it("all five accounts see exactly that portal's trip on every portal, and nobody is assigned anywhere", async () => {
    for (const who of sales) {
      for (const [template, key] of Object.entries(KEYS)) {
        const res = await listTrips(who, key);
        assert.equal(res.status, 200);
        assert.deepEqual(res.body.trips.map((t) => t.id), [bound[template].id], template);
      }
    }
    const { rows } = await pool.query("SELECT count(*)::int AS n FROM school_details WHERE cardinality(sales_assigned) > 0");
    assert.equal(rows[0].n, 0, "no assignment was needed or created");
  });

  it("all five can read and edit the itinerary, upload a document, and upload and read the school logo of the bound trip", async () => {
    const template = "domestic_payment";
    const key = KEYS[template];
    const trip = bound[template];
    for (const who of sales) {
      assert.equal((await readItin(who, trip, key)).status, 200);
      assert.equal((await addItin(who, trip, key)).status, 201);
      assert.equal((await listDocs(who, trip, key)).status, 200);
      const doc = await upDoc(who, trip, key);
      assert.equal(doc.status, 201, JSON.stringify(doc.body));
      assert.equal((await upLogo(who, trip, key)).status, 200);
      assert.equal((await getLogo(who, trip, key)).status, 200);
    }
  });

  it("when a portal is bound to a different trip, all five accounts see the new trip and lose the old one, automatically", async () => {
    const oldTrip = bound.domestic_none;
    const newTrip = await makeTrip("domestic_none", "Next Year 2028", { deployed: false });
    await syncSchoolDetails(pool, oldTrip.id, { isDeployed: false, salesIds: [] });
    await syncSchoolDetails(pool, newTrip.id, { isDeployed: true, salesIds: [] });
    for (const who of sales) {
      assert.deepEqual((await listTrips(who, KEYS.domestic_none)).body.trips.map((t) => t.id), [newTrip.id]);
      assert.equal((await readItin(who, newTrip, KEYS.domestic_none)).status, 200);
      assert.equal((await readItin(who, oldTrip, KEYS.domestic_none)).status, 403, "the replaced trip is no longer reachable");
    }
  });
});

describe("no access to unrelated trips", () => {
  it("a portal's key never opens another portal's bound trip (read, write, documents, logo)", async () => {
    const mine = KEYS.domestic_none;
    for (const other of ["domestic_payment", "international_none", "international_payment"]) {
      const trip = bound[other];
      for (const who of [sales[0], sales[4]]) {
        assert.equal((await readItin(who, trip, mine)).status, 403, `${other} itinerary`);
        assert.equal((await addItin(who, trip, mine)).status, 403, `${other} add`);
        assert.equal((await listDocs(who, trip, mine)).status, 403, `${other} docs`);
        assert.equal((await upDoc(who, trip, mine)).status, 403, `${other} upload`);
        assert.equal((await upLogo(who, trip, mine)).status, 403, `${other} logo`);
        assert.equal((await getLogo(who, trip, mine)).status, 403, `${other} logo read`);
      }
    }
  });

  it("an unbound trip of the same template, and an unknown trip, are refused", async () => {
    const spare = await makeTrip("domestic_none", "Spare Draft 2027", { deployed: false });
    for (const who of sales) {
      assert.equal((await readItin(who, spare, KEYS.domestic_none)).status, 403);
      assert.equal((await upLogo(who, spare, KEYS.domestic_none)).status, 403);
      assert.equal((await readItin(who, { id: "00000000-0000-4000-8000-000000000000" }, KEYS.domestic_none)).status, 403);
      assert.equal((await readItin(who, { id: "not-a-uuid" }, KEYS.domestic_none)).status, 403);
    }
  });

  it("with no verified portal key (none, wrong, or a browser's guess) Sales reach only trips assigned to them: an unassigned account gets nothing", async () => {
    const trip = bound.domestic_none;
    for (const who of sales) {
      for (const key of [null, "wrong-secret", "key-domestic-none-x", "KEY-DOMESTIC-NONE", ""]) {
        assert.deepEqual((await listTrips(who, key)).body.trips, [], `list with key ${JSON.stringify(key)}`);
        assert.equal((await readItin(who, trip, key)).status, 403);
        assert.equal((await upLogo(who, trip, key ?? "x")).status, 403);
      }
    }
  });

  it("an assignment still works without a portal key, and only for the assigned trip", async () => {
    await syncSchoolDetails(pool, bound.international_none.id, { isDeployed: true, salesIds: [salesIds[0]] });
    assert.deepEqual((await listTrips(sales[0], null)).body.trips.map((t) => t.id), [bound.international_none.id]);
    assert.equal((await readItin(sales[0], bound.international_none, null)).status, 200);
    assert.equal((await readItin(sales[0], bound.domestic_none, null)).status, 403);
    assert.equal((await readItin(sales[1], bound.international_none, null)).status, 403);
  });
});

describe("who is still refused", () => {
  it("a disabled Sales account, a signed-out caller and a parent get nothing, even with the right portal key", async () => {
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = 'sales3@example.com'");
    const key = KEYS.domestic_none;
    assert.equal((await listTrips(sales[2], key)).status, 401);
    assert.equal((await readItin(sales[2], bound.domestic_none, key)).status, 401);
    assert.equal((await h.api.get("/api/admin/itinerary/trips", as(key))).status, 401);
    const parent = await h.signUp("parent@example.com");
    const asParent = await h.api.get("/api/admin/itinerary/trips", { headers: { cookie: h.cookieOf(parent.res ?? parent), "x-portal-key": key } });
    assert.ok([401, 403].includes(asParent.status), String(asParent.status));
    assert.equal((await h.api.get(`/api/admin/trips/${bound.domestic_none.id}/itinerary`, { headers: { cookie: h.cookieOf(parent.res ?? parent), "x-portal-key": key } })).status >= 400, true);
  });

  it("an active Sales account's access is the same on every request: the trip list shows only the bound trip, never a draft or another school", async () => {
    await makeTrip("domestic_none", "Draft A", { deployed: false });
    await makeTrip("domestic_none", "Draft B", { deployed: false });
    const res = await listTrips(sales[1], KEYS.domestic_none);
    assert.deepEqual(res.body.trips.map((t) => t.title), ["Bound domestic_none 2027"]);
  });
});

describe("only an ACTIVE bound trip is reachable: draft and closed are not", () => {
  const template = "domestic_none";
  const key = KEYS[template];
  const setStatus = (trip, status) => syncSchoolDetails(pool, trip.id, { isDeployed: true, salesIds: [], status });
  const everything = async (who, trip, k) => ({
    list: (await listTrips(who, k)).body.trips?.map((t) => t.id),
    read: (await readItin(who, trip, k)).status,
    add: (await addItin(who, trip, k)).status,
    docs: (await listDocs(who, trip, k)).status,
    upload: (await upDoc(who, trip, k)).status,
    logoPut: (await upLogo(who, trip, k)).status,
    logoGet: (await getLogo(who, trip, k)).status,
  });

  it("active: all five accounts reach the trip through every route", async () => {
    for (const who of sales) {
      assert.deepEqual(await everything(who, bound[template], key), { list: [bound[template].id], read: 200, add: 201, docs: 200, upload: 201, logoPut: 200, logoGet: 200 });
    }
  });

  for (const status of ["draft", "closed"]) {
    it(`${status}: the trip leaves the Sales list and every route refuses it, for all five accounts`, async () => {
      await setStatus(bound[template], status);
      for (const who of sales) {
        assert.deepEqual(await everything(who, bound[template], key), { list: [], read: 403, add: 403, docs: 403, upload: 403, logoPut: 403, logoGet: 403 }, `${status} for one account`);
      }
    });

    it(`${status}: the trip is out of reach by assignment too, with or without a portal key`, async () => {
      await syncSchoolDetails(pool, bound[template].id, { isDeployed: true, salesIds: [salesIds[0]], status });
      for (const k of [null, key]) {
        assert.deepEqual((await listTrips(sales[0], k)).body.trips, [], `list, key ${k}`);
        assert.equal((await readItin(sales[0], bound[template], k)).status, 403);
        assert.equal((await upLogo(sales[0], bound[template], k ?? "x")).status, 403);
        assert.equal((await listDocs(sales[0], bound[template], k)).status, 403);
      }
    });
  }

  it("reopening the trip restores access at once; closing it again removes it, and nothing was deleted along the way", async () => {
    assert.equal((await addItin(sales[0], bound[template], key)).status, 201);
    await setStatus(bound[template], "closed");
    assert.equal((await readItin(sales[1], bound[template], key)).status, 403);
    await setStatus(bound[template], "active");
    const back = await readItin(sales[1], bound[template], key);
    assert.equal(back.status, 200);
    assert.equal(back.body.items.length, 1, "the itinerary item added earlier was kept");
  });

  it("an assigned trip that is NOT bound to any portal keeps its old access, whatever its status (draft)", async () => {
    const spare = await makeTrip(template, "Assigned Draft 2027", { deployed: false }); // draft, not bound
    await syncSchoolDetails(pool, spare.id, { isDeployed: false, salesIds: [salesIds[2]] });
    assert.deepEqual((await listTrips(sales[2], null)).body.trips.map((t) => t.id), [spare.id]);
    assert.equal((await readItin(sales[2], spare, null)).status, 200);
    assert.equal((await readItin(sales[3], spare, null)).status, 403, "unassigned accounts still cannot");
    assert.equal((await readItin(sales[2], spare, key)).status, 403, "on a portal, only the bound trip is in scope");
  });
});
