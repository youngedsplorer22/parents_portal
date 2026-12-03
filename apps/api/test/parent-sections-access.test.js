import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, submitEnrolment, validAnswers } from "./harness.js";
import { startFakeDrive } from "./fake-drive.js";
import { createTestPool, registrationFields, resetTables, slugsOf } from "./helpers.js";

// What a parent may see, by the state of their OWN form: before they submit, no itinerary and no trip document (list or download);
// after they submit, those sections open. The trip's payment mode decides whether Payment Status exists for them at all: it is
// reported only for a paid trip. The server enforces all of it; the browser only mirrors it.
const pool = createTestPool();
let fake;
let h;
let admin;
let paid;
let free;
const DOC = { insurance: "11111111-1111-4111-8111-111111111111", transport: "22222222-2222-4222-8222-222222222222", itinerary: "33333333-3333-4333-8333-333333333333" };

beforeEach(async () => {
  await resetTables(pool);
  fake = await startFakeDrive({ account: "dest@example.com" });
  h = await startApp({ db: pool, drive: fake });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  const school = (await admin.as.post("/api/admin/schools", { name: "Greenwood School" })).body.school;
  const make = async (title, tourType, paymentMode) =>
    (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title, tourType, paymentMode, academicYear: "2027-28" })).body.trip;
  paid = await make("Jaipur 2027", "domestic", "payment");
  free = await make("Goa 2027", "international", "none");
  for (const t of [paid, free]) {
    await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${t.id}/public-registration`, { enabled: true });
  }
  const docs = Object.entries(DOC).map(([type, id]) => ({ id, document_type: type, display_name: `${type}.pdf`, mime_type: "application/pdf", size_bytes: 10, drive_file_id: "x" }));
  await pool.query("UPDATE school_details SET documents = $2::jsonb, itinerary = $3::jsonb WHERE id = $1", [paid.id, JSON.stringify(docs), JSON.stringify([{ id: "44444444-4444-4444-8444-444444444444", day_number: 1, position: 1, title: "Arrive", details: null, updated_at: new Date().toISOString() }])]);
});
afterEach(async () => {
  await h.services.onboarding.drainPdfStorage();
  await h.close();
  await fake.close();
});
after(() => pool.end());

async function join(email, trip) {
  const verificationToken = await h.verifiedToken(email, "registration");
  const res = await h.api.post("/api/registrations", { ...registrationFields(email, { role: "Student" }), verificationToken, publicTrip: slugsOf(trip) });
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const cookie = h.cookieOf(res);
  return { cookie, enrolmentId: (await h.api.get("/api/enrolments", { cookie })).body.enrolments[0].id };
}
const get = (who, path) => h.api.get(`/api/enrolments/${who.enrolmentId}${path}`, { cookie: who.cookie });

describe("itinerary and trip documents open only after the parent's own form is submitted", () => {
  it("before submitting: itinerary, every document list and every download are a plain 404 with no data", async () => {
    const me = await join("a@example.com", paid);
    for (const path of ["/itinerary", "/documents?type=insurance", "/documents?type=transport", "/documents?type=itinerary", `/documents/${DOC.insurance}`, `/documents/${DOC.transport}`]) {
      const res = await get(me, path);
      assert.equal(res.status, 404, path);
      assert.doesNotMatch(JSON.stringify(res.body), /Arrive|insurance\.pdf|ticket|Jaipur/i, path);
    }
  });

  it("a saved draft is still not enough", async () => {
    const me = await join("a@example.com", paid);
    const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: {}, currentSection: null, version: null, enrolmentId: me.enrolmentId }, { cookie: me.cookie });
    assert.ok(saved.status === 200 || saved.status === 400, String(saved.status));
    assert.equal((await get(me, "/itinerary")).status, 404);
    assert.equal((await get(me, "/documents?type=insurance")).status, 404);
  });

  it("after submitting: the itinerary and the insurance, ticket and itinerary documents are listed", async () => {
    const me = await join("a@example.com", paid);
    await submitEnrolment(h, me);
    const it = await get(me, "/itinerary");
    assert.equal(it.status, 200);
    assert.deepEqual(it.body.items.map((i) => i.title), ["Arrive"]);
    for (const [type, id] of Object.entries(DOC)) {
      const res = await get(me, `/documents?type=${type}`);
      assert.equal(res.status, 200, type);
      assert.deepEqual(res.body.documents.map((d) => d.id), [id], type);
    }
  });

  it("a parent who has submitted never sees another parent's gate open: a second, unsubmitted parent of the same trip still gets 404", async () => {
    const a = await join("a@example.com", paid);
    const b = await join("b@example.com", paid);
    await submitEnrolment(h, a);
    assert.equal((await get(a, "/itinerary")).status, 200);
    assert.equal((await get(b, "/itinerary")).status, 404);
    assert.equal((await get(b, "/documents?type=transport")).status, 404);
    assert.equal((await h.api.get(`/api/enrolments/${a.enrolmentId}/itinerary`, { cookie: b.cookie })).status, 404);
  });
});

describe("Payment Status is reported only for a paid trip", () => {
  it("a paid trip says payment is required, in the registration list and in the form state", async () => {
    const me = await join("a@example.com", paid);
    const list = (await h.api.get("/api/enrolments", { cookie: me.cookie })).body.enrolments[0];
    assert.equal(list.payment.required, true);
    const state = await h.api.get(`/api/onboarding?enrolmentId=${me.enrolmentId}`, { cookie: me.cookie });
    assert.equal(state.body.trip.payment.required, true);
  });

  it("a free trip says no payment is required, anywhere a parent can read it", async () => {
    const me = await join("a@example.com", free);
    const list = (await h.api.get("/api/enrolments", { cookie: me.cookie })).body.enrolments[0];
    assert.equal(list.payment.required, false);
    const state = await h.api.get(`/api/onboarding?enrolmentId=${me.enrolmentId}`, { cookie: me.cookie });
    assert.equal(state.body.trip.payment.required, false);
    assert.equal(state.body.trip.payment.status, "not_required");
  });
});

describe("the form of a trip enrolment, before it is submitted", () => {
  const body = (who, name, over = {}) => ({ tourType: "domestic", data: { ...validAnswers(over.tourType ?? "domestic", "student"), ...((over.tourType ?? "domestic") === "domestic" ? { fullName: name } : {}) }, currentSection: null, version: null, enrolmentId: who.enrolmentId, ...over });

  it("simultaneous first saves of one enrolment: exactly one wins, the rest are told it changed, and there is still exactly one form", async () => {
    const me = await join("a@example.com", paid);
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => h.api.put("/api/onboarding", body(me, `Tab ${i}`), { cookie: me.cookie })));
    assert.equal(results.filter((r) => r.status === 200).length, 1, JSON.stringify(results.map((r) => r.status)));
    assert.ok(results.filter((r) => r.status !== 200).every((r) => r.body.error.code === "VERSION_CONFLICT"));
    assert.equal((await pool.query("SELECT count(*)::int n FROM onboarding_details")).rows[0].n, 1);
  });

  it("the tour type is fixed by the trip: another tour type is refused and nothing changes", async () => {
    const me = await join("a@example.com", paid);
    const res = await h.api.put("/api/onboarding", body(me, "Asha", { tourType: "international" }), { cookie: me.cookie });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "TOUR_FIXED_BY_TRIP");
    assert.equal((await pool.query("SELECT tour_type FROM onboarding_details")).rows[0].tour_type, "domestic");
  });

  it("after submitting, the form can be neither edited nor submitted again", async () => {
    const me = await join("a@example.com", paid);
    await submitEnrolment(h, me);
    const edit = await h.api.put("/api/onboarding", body(me, "Changed", { version: 2 }), { cookie: me.cookie });
    assert.equal(edit.status, 409);
    assert.equal(edit.body.error.code, "FORM_SUBMITTED");
    const again = await h.api.post("/api/onboarding/submit", { version: 2, enrolmentId: me.enrolmentId, declarationAccepted: true, declarationVersion: "2026-10-v1", signatureName: "Asha Rao" }, { cookie: me.cookie });
    assert.ok([409, 422].includes(again.status), String(again.status));
    assert.equal((await pool.query("SELECT data->>'fullName' AS n FROM onboarding_details")).rows[0].n, "Asha Rao");
  });
});

describe("registration records", () => {
  it("a trip registration stores the caller's IP on the enrolment (the account row holds none)", async () => {
    const me = await join("a@example.com", paid);
    const { rows } = await pool.query("SELECT host(registration_ip) AS ip FROM onboarding_details WHERE id = $1", [me.enrolmentId]);
    assert.match(rows[0].ip, /^(127\.0\.0\.1|::1)$/);
  });
});
