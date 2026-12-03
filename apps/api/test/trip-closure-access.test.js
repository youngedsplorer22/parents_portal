import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, validAnswers } from "./harness.js";
import { ACK, createTestPool, registrationFields, resetTables, slugsOf } from "./helpers.js";
import { startFakeDrive } from "./fake-drive.js";

// A closed trip gives its parents no access at all: not the form, not the PDF, not the itinerary, not any trip document, and
// not a save or a submit. Nothing is deleted: the records stay, and the access comes back if the trip is made active again.
const pool = createTestPool();
let fake;
let h;
let admin;
let tripA;
let tripB;

const ANSWERS = { ...validAnswers("domestic", "student"), fullName: "Asha Rao", dateOfBirth: "2016-05-04", phone: "9876543210" };
const DOC_ID = "11111111-1111-4111-8111-111111111111";

beforeEach(async () => {
  await resetTables(pool);
  fake = await startFakeDrive({ account: "dest@example.com" });
  h = await startApp({ db: pool, drive: fake });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  const school = (await admin.as.post("/api/admin/schools", { name: "Greenwood School" })).body.school;
  const make = async (title) => (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title, tourType: "domestic", paymentMode: "none", academicYear: "2027-28" })).body.trip;
  tripA = await make("Jaipur 2027");
  tripB = await make("Goa 2027");
  for (const t of [tripA, tripB]) {
    await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${t.id}/public-registration`, { enabled: true });
  }
  // One trip document on tripA, so a document list and download have something to find.
  await pool.query(
    "UPDATE school_details SET documents = $2::jsonb WHERE id = $1",
    [tripA.id, JSON.stringify([{ id: DOC_ID, document_type: "transport", display_name: "Train ticket.pdf", mime_type: "application/pdf", size_bytes: 10, drive_file_id: "no-such-drive-file" }])],
  );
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
async function submit(who) {
  const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: ANSWERS, currentSection: null, version: null, enrolmentId: who.enrolmentId }, { cookie: who.cookie });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const res = await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId: who.enrolmentId, ...ACK }, { cookie: who.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  await h.services.onboarding.drainPdfStorage();
}
const close = (trip) => admin.as.post(`/api/admin/trips/${trip.id}/status`, { status: "closed" });
const reopen = (trip) => admin.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
const q = (who) => `enrolment=${who.enrolmentId}`;
const calls = (who) => ({
  form: () => h.api.get(`/api/onboarding?${q(who)}`, { cookie: who.cookie }),
  formNoId: () => h.api.get("/api/onboarding", { cookie: who.cookie }),
  pdf: () => h.api.get(`/api/onboarding/pdf?${q(who)}`, { cookie: who.cookie }),
  pdfStatus: () => h.api.get(`/api/onboarding/pdf/status?${q(who)}`, { cookie: who.cookie }),
  pdfRetry: () => h.api.post("/api/onboarding/pdf/retry", { enrolmentId: who.enrolmentId }, { cookie: who.cookie }),
  itinerary: () => h.api.get(`/api/enrolments/${who.enrolmentId}/itinerary`, { cookie: who.cookie }),
  docs: () => h.api.get(`/api/enrolments/${who.enrolmentId}/documents?type=transport`, { cookie: who.cookie }),
  download: () => h.api.get(`/api/enrolments/${who.enrolmentId}/documents/${DOC_ID}`, { cookie: who.cookie }),
  save: () => h.api.put("/api/onboarding", { tourType: "domestic", data: { fullName: "Changed" }, currentSection: null, version: 1, enrolmentId: who.enrolmentId }, { cookie: who.cookie }),
  submit: () => h.api.post("/api/onboarding/submit", { version: 1, enrolmentId: who.enrolmentId, ...ACK }, { cookie: who.cookie }),
  discard: () => h.api.del(`/api/onboarding?${q(who)}`, { cookie: who.cookie }),
});

describe("a closed trip: every parent endpoint refuses", () => {
  it("form, PDF, PDF status, retry, save, submit and discard are 403 TRIP_CLOSED, with nothing of the trip in the answer", async () => {
    const me = await join("a@example.com", tripA);
    await submit(me);
    const c = calls(me);
    assert.equal((await c.form()).status, 200);
    assert.equal((await c.pdf()).status, 200);
    await close(tripA);
    for (const name of ["form", "formNoId", "pdf", "pdfStatus", "pdfRetry", "save", "submit", "discard"]) {
      const res = await c[name]();
      assert.equal(res.status, 403, `${name}: ${JSON.stringify(res.body)}`);
      assert.equal(res.body.error.code, "TRIP_CLOSED", name);
      assert.doesNotMatch(JSON.stringify(res.body), /Asha|Jaipur|Greenwood/, name);
    }
  });

  it("itinerary, document list and document download are a plain 404, with nothing of the trip in the answer", async () => {
    const me = await join("b@example.com", tripA);
    await submit(me);
    const c = calls(me);
    assert.equal((await c.itinerary()).status, 200);
    assert.equal((await c.docs()).status, 200);
    assert.equal((await c.docs()).body.documents?.length ?? (await c.docs()).body.length, 1);
    await close(tripA);
    for (const name of ["itinerary", "docs", "download"]) {
      const res = await c[name]();
      assert.equal(res.status, 404, `${name}: ${JSON.stringify(res.body)}`);
      assert.doesNotMatch(JSON.stringify(res.body), /Train ticket|Jaipur|no-such-drive-file/, name);
    }
  });

  it("an archived trip is closed to its parents too", async () => {
    const me = await join("c@example.com", tripA);
    await submit(me);
    await admin.as.post(`/api/admin/trips/${tripA.id}/status`, { status: "archived" });
    assert.equal((await calls(me).form()).status, 403);
    assert.equal((await calls(me).pdf()).status, 403);
    assert.equal((await calls(me).itinerary()).status, 404);
  });

  it("the enrolment list and the resume answer leave a closed trip out", async () => {
    const me = await join("d@example.com", tripA);
    await close(tripA);
    assert.deepEqual((await h.api.get("/api/enrolments", { cookie: me.cookie })).body.enrolments, []);
    assert.deepEqual((await h.api.get("/api/enrolments/resume", { cookie: me.cookie })).body, { status: "none" });
  });

  it("a parent cannot start a new registration on a closed trip either", async () => {
    await close(tripA);
    const verificationToken = await h.verifiedToken("e@example.com", "registration");
    const res = await h.api.post("/api/registrations", { ...registrationFields("e@example.com", { role: "Student" }), verificationToken, publicTrip: slugsOf(tripA) });
    assert.ok([404, 409].includes(res.status), JSON.stringify(res.body));
  });
});

describe("closing keeps the history and does not touch other trips", () => {
  it("the submitted form, its PDF record and the trip documents are all still stored after closing", async () => {
    const me = await join("f@example.com", tripA);
    await submit(me);
    await close(tripA);
    const { rows } = await pool.query("SELECT status, data->>'fullName' AS name, pdf->>'status' AS pdf FROM onboarding_details WHERE id = $1", [me.enrolmentId]);
    assert.deepEqual(rows[0], { status: "submitted", name: "Asha Rao", pdf: "stored" });
    const { rows: docs } = await pool.query("SELECT jsonb_array_length(documents) AS n FROM school_details WHERE id = $1", [tripA.id]);
    assert.equal(docs[0].n, 1);
    assert.equal(fake.uploads().length, 1, "the PDF stays in Drive");
  });

  it("a parent with a closed trip and an active trip keeps full access to the active one only", async () => {
    const old = await join("g@example.com", tripA);
    await submit(old);
    await close(tripA);
    const login = await h.api.post("/api/enrolments", { trip: slugsOf(tripB) }, { cookie: old.cookie });
    assert.ok([200, 201].includes(login.status), JSON.stringify(login.body));
    const list = (await h.api.get("/api/enrolments", { cookie: old.cookie })).body.enrolments;
    assert.equal(list.length, 1);
    assert.equal(list[0].title, "Goa 2027");
    const current = await h.api.get("/api/onboarding", { cookie: old.cookie });
    assert.equal(current.status, 200, JSON.stringify(current.body));
    assert.equal(current.body.trip.title, "Goa 2027", "the page shows the active trip, never the closed one");
    assert.equal((await h.api.get(`/api/onboarding?enrolment=${old.enrolmentId}`, { cookie: old.cookie })).status, 403);
  });

  it("making the trip active again gives access back, with the same form and PDF", async () => {
    const me = await join("h@example.com", tripA);
    await submit(me);
    await close(tripA);
    assert.equal((await calls(me).form()).status, 403);
    await reopen(tripA);
    const form = await calls(me).form();
    assert.equal(form.status, 200);
    assert.equal(form.body.form.status, "submitted");
    assert.equal((await calls(me).pdf()).status, 200);
  });

  it("a submitted form stays locked while the trip is active: no edit, no second submit (backend and database)", async () => {
    const me = await join("i@example.com", tripA);
    await submit(me);
    const c = calls(me);
    const edit = await h.api.put("/api/onboarding", { tourType: "domestic", data: { ...ANSWERS, fullName: "Changed" }, currentSection: null, version: 2, enrolmentId: me.enrolmentId }, { cookie: me.cookie });
    assert.equal(edit.status, 409);
    assert.equal(edit.body.error.code, "FORM_SUBMITTED");
    assert.equal((await c.discard()).status, 409);
    await assert.rejects(
      pool.query("UPDATE onboarding_details SET data = '{}'::jsonb WHERE id = $1", [me.enrolmentId]),
      /frozen/,
    );
    assert.equal((await pool.query("SELECT data->>'fullName' AS n FROM onboarding_details WHERE id = $1", [me.enrolmentId])).rows[0].n, "Asha Rao");
  });

  it("closing a trip does not stop its PDF from reaching Drive: the background storage has no parent session and still completes", async () => {
    const me = await join("j@example.com", tripA);
    fake.fail(/POST \/upload/, { status: 403, reason: "storageQuotaExceeded" });
    const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: ANSWERS, currentSection: null, version: null, enrolmentId: me.enrolmentId }, { cookie: me.cookie });
    await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId: me.enrolmentId, ...ACK }, { cookie: me.cookie });
    await h.services.onboarding.drainPdfStorage();
    assert.equal((await pool.query("SELECT pdf->>'status' AS s FROM onboarding_details WHERE id = $1", [me.enrolmentId])).rows[0].s, "failed");
    await close(tripA);
    await pool.query("UPDATE onboarding_details SET pdf = jsonb_set(pdf, '{next_retry_at}', to_jsonb(now() - interval '1 hour')) WHERE id = $1", [me.enrolmentId]);
    await h.services.onboarding.sweepPdfStorage({ limit: 5 });
    await h.services.onboarding.drainPdfStorage();
    assert.equal((await pool.query("SELECT pdf->>'status' AS s FROM onboarding_details WHERE id = $1", [me.enrolmentId])).rows[0].s, "stored");
    assert.equal(fake.uploads().length, 1);
  });
});
