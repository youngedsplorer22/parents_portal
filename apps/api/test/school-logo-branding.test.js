import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, registrationFields, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";

// School logo branding: the logo Sales uploads in Manage Trip is the one a school's parents see, before and after signing in,
// and only that school's. Everything here goes through the real Sales upload route and the real public routes.
const pool = createTestPool();
let h;
let dev;
let sales;
let salesId;
let a;
let b;

const PNG_A = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0xa1)]);
const PNG_B = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0xb2)]);
const PNG_A2 = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 0xc3)]);

async function makeSchoolTrip(name, branch, title) {
  const school = (await dev.as.post("/api/admin/schools", { name, branch })).body.school;
  const trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title, tourType: "domestic", destination: "Manali", paymentMode: "none" })).body.trip;
  await dev.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
  await dev.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, trip.id, { isDeployed: false, salesIds: [salesId] });
  return { school, trip, words: slugsOf(trip) };
}
const uploadLogo = (tripId, bytes, type = "image/png") =>
  sales.as.put(`/api/admin/trips/${tripId}/school-logo`, bytes, { raw: true, headers: { "content-type": type } });
const joinInfo = (t) => h.api.get(`/api/join/${t.words.school}/${t.words.branch}/${t.words.trip}`);
const logoBytes = async (url) => Buffer.from(await (await fetch(h.base + url)).arrayBuffer());
const register = async (email, t) => {
  const verificationToken = await h.verifiedToken(email, "registration");
  const res = await h.api.post("/api/registrations", { ...registrationFields(email, { role: "Student" }), verificationToken, publicTrip: t.words });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  return h.cookieOf(res);
};

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
  dev = await h.staffUser({ email: "dev@example.com", role: "admin" }); // test-only fixture standing in for the developer CLI
  sales = await h.staffUser({ email: "sales@example.com", role: "sales", name: "Sam Sales" });
  salesId = (await pool.query("SELECT id FROM login_details WHERE email_normalized = 'sales@example.com'")).rows[0].id;
  a = await makeSchoolTrip("Greenfield Public School", "Kolkata", "Winter Trip");
  b = await makeSchoolTrip("Riverdale Academy", "Delhi", "Spring Trip");
});
afterEach(() => h.close());
after(() => pool.end());

describe("each school's own logo, from the trip's registration link", () => {
  it("different schools get different logos, each its own bytes, on the public page", async () => {
    assert.equal((await uploadLogo(a.trip.id, PNG_A)).status, 200);
    assert.equal((await uploadLogo(b.trip.id, PNG_B)).status, 200);
    const pa = (await joinInfo(a)).body.school.logo;
    const pb = (await joinInfo(b)).body.school.logo;
    assert.match(pa, /^\/api\/school-logos\/greenfield-public-school\/kolkata\?v=\d+$/);
    assert.match(pb, /^\/api\/school-logos\/riverdale-academy\/delhi\?v=\d+$/);
    assert.notEqual(pa, pb);
    assert.ok((await logoBytes(pa)).equals(PNG_A));
    assert.ok((await logoBytes(pb)).equals(PNG_B));
  });

  it("each school's parents see only their own school's logo inside the signed-in portal", async () => {
    await uploadLogo(a.trip.id, PNG_A);
    await uploadLogo(b.trip.id, PNG_B);
    const cookieA = await register("a@example.com", a);
    const cookieB = await register("b@example.com", b);
    const stateA = (await h.api.get("/api/onboarding", { cookie: cookieA })).body.trip;
    const stateB = (await h.api.get("/api/onboarding", { cookie: cookieB })).body.trip;
    assert.ok((await logoBytes(stateA.schoolLogo)).equals(PNG_A));
    assert.ok((await logoBytes(stateB.schoolLogo)).equals(PNG_B));
    const listA = (await h.api.get("/api/enrolments", { cookie: cookieA })).body.enrolments;
    assert.deepEqual(listA.map((e) => e.schoolLogo), [stateA.schoolLogo]);
    assert.ok(!JSON.stringify(stateA).includes("riverdale"), "nothing of the other school is in this school's record");
  });

  it("replacing the logo changes what every page shows at once, for parents who already registered, with no re-registration", async () => {
    await uploadLogo(a.trip.id, PNG_A);
    const cookie = await register("a@example.com", a);
    const before = (await h.api.get("/api/onboarding", { cookie })).body.trip.schoolLogo;
    const pageBefore = (await joinInfo(a)).body.school.logo;
    assert.equal(pageBefore, before);
    assert.equal((await uploadLogo(a.trip.id, PNG_A2)).status, 200);
    const after = (await h.api.get("/api/onboarding", { cookie })).body.trip.schoolLogo;
    const pageAfter = (await joinInfo(a)).body.school.logo;
    assert.notEqual(after, before, "a new version address, so browsers fetch the new image");
    assert.equal(pageAfter, after);
    assert.ok((await logoBytes(after)).equals(PNG_A2));
    assert.equal((await h.api.get("/api/enrolments", { cookie })).body.enrolments[0].schoolLogo, after);
  });

  it("a school with no uploaded logo has no logo address anywhere, so the page shows Young Edsplorer alone", async () => {
    await uploadLogo(a.trip.id, PNG_A); // the other school has one; it must not leak to this one
    const page = (await joinInfo(b)).body;
    assert.equal(page.school.logo, undefined);
    const cookie = await register("b@example.com", b);
    assert.equal((await h.api.get("/api/onboarding", { cookie })).body.trip.schoolLogo, null);
    assert.equal((await h.api.get("/api/enrolments", { cookie })).body.enrolments[0].schoolLogo, null);
  });

  it("an invalid, unknown or mixed trip context never reveals another school's logo", async () => {
    await uploadLogo(a.trip.id, PNG_A);
    await uploadLogo(b.trip.id, PNG_B);
    const mixed = [
      [a.words.school, a.words.branch, b.words.trip], // school A's words with school B's trip
      [b.words.school, a.words.branch, a.words.trip],
      [a.words.school, b.words.branch, a.words.trip],
      ["no-such-school", "main", "no-such-trip"],
      [a.words.school, a.words.branch, "no-such-trip"],
    ];
    for (const [s, br, t] of mixed) {
      const res = await h.api.get(`/api/join/${s}/${br}/${t}`);
      assert.equal(res.status, 404, `${s}/${br}/${t}`);
      assert.equal(res.body.error.code, "TRIP_NOT_FOUND");
      assert.ok(!JSON.stringify(res.body).includes("school-logos"), "no logo address in the refusal");
    }
    for (const bad of ["../x", "%2e%2e", "a b", "UPPER", ""]) {
      const res = await h.api.get(`/api/join/${bad}/main/trip`);
      assert.ok([404, 400].includes(res.status), bad);
    }
    assert.equal((await fetch(`${h.base}/api/school-logos/no-such-school/main`)).status, 404);
  });

  it("a private (not yet open) trip does not hand out its school's logo through the public page", async () => {
    await uploadLogo(b.trip.id, PNG_B);
    await dev.as.post(`/api/admin/trips/${b.trip.id}/public-registration`, { enabled: false });
    const res = await joinInfo(b);
    assert.equal(res.status, 404);
    assert.ok(!JSON.stringify(res.body).includes("school-logos"));
  });

  it("only Sales assigned to the trip can change the logo, and a signed-out caller cannot", async () => {
    const other = await h.staffUser({ email: "other@example.com", role: "sales", name: "Other Sales" });
    const denied = await other.as.put(`/api/admin/trips/${a.trip.id}/school-logo`, PNG_A, { raw: true, headers: { "content-type": "image/png" } });
    assert.equal(denied.status, 403);
    const anon = await h.api.put(`/api/admin/trips/${a.trip.id}/school-logo`, PNG_A, { raw: true, headers: { "content-type": "image/png" } });
    assert.ok([401, 403].includes(anon.status));
    assert.equal((await joinInfo(a)).body.school.logo, undefined, "nothing was stored");
  });
});
