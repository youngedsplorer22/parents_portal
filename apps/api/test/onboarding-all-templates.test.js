import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { ACK, createTestPool, registrationFields, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";
import { getDefinition } from "../src/modules/onboarding/definitions.js";

// The whole registration, for each of the four portal templates and each participant role: every answer the form asks for is
// saved section by section exactly as the wizard sends it (a full snapshot each time), is the same thing the final check reads,
// and a registration with all required answers submits and then locks. A genuinely empty required answer is refused, by name.
const pool = createTestPool();
let h;
let dev;
const KEYS = { domestic_none: "k-dn", domestic_payment: "k-dp", international_none: "k-in", international_payment: "k-ip" };
const SHAPE = { domestic_none: ["domestic", "none"], domestic_payment: ["domestic", "payment"], international_none: ["international", "none"], international_payment: ["international", "payment"] };
const ROLES = [["Student", "student"], ["Teacher", "teacher"], ["Team Leader", "team_leader"]];
const DATES = { dateOfBirth: "2015-03-02", passportIssueDate: "2020-01-10", passportExpiryDate: "2030-01-09", panHolderDob: "1985-03-02" };
let seq = 0;

/** A valid answer for every field the definition asks for (optional ones included). */
function sampleAnswers(def) {
  const out = {};
  for (const s of def.sections) {
    for (const f of s.fields) {
      if (f.type === "derived") continue;
      if (f.type === "select") out[f.key] = f.options[0];
      else if (f.type === "date") out[f.key] = DATES[f.key] ?? "2015-03-02";
      else if (f.rule === "phone") out[f.key] = "9876543210";
      else if (f.key === "passportNumber") out[f.key] = "P1234567";
      else if (f.key === "panNumber") out[f.key] = "ABCDE1234F";
      else if (f.rule === "personName") out[f.key] = "Asha Rao";
      else out[f.key] = f.key === "classSection" ? "4-B" : "abc";
    }
  }
  return out;
}

async function setUp(templateKey, role) {
  const [tourType, paymentMode] = SHAPE[templateKey];
  const n = ++seq;
  const school = (await dev.as.post("/api/admin/schools", { name: `School ${n}`, branch: "Main" })).body.school;
  const trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title: `Trip ${n}`, tourType, paymentMode, destination: "X" })).body.trip;
  await dev.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
  await dev.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, trip.id, { isDeployed: true });
  const email = `p${n}@example.com`;
  const verificationToken = await h.verifiedToken(email, "registration");
  const reg = await h.api.post("/api/registrations", { ...registrationFields(email, { role }), verificationToken, publicTrip: slugsOf(trip) }, { headers: { "x-portal-key": KEYS[templateKey] } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const cookie = h.cookieOf(reg);
  const state = (await h.api.get("/api/onboarding", { cookie })).body;
  return { cookie, enrolmentId: state.enrolmentId, tourType, def: getDefinition(tourType, state.role), roleKey: state.role };
}
/** Saves like the wizard: after each section a full snapshot of everything answered so far. */
async function fillIn(ctx, answers, { omit } = {}) {
  let data = {};
  let version = null;
  for (const s of ctx.def.sections) {
    for (const f of s.fields) if (f.type !== "derived" && f.key in answers && f.key !== omit) data[f.key] = answers[f.key];
    data = { ...data };
    const res = await h.api.put("/api/onboarding", { tourType: ctx.tourType, data, currentSection: s.id, version, enrolmentId: ctx.enrolmentId }, { cookie: ctx.cookie });
    assert.equal(res.status, 200, `${s.id}: ${JSON.stringify(res.body)}`);
    version = res.body.form.version;
  }
  return version;
}
const submit = (ctx, version) => h.api.post("/api/onboarding/submit", { version, ...ACK, enrolmentId: ctx.enrolmentId }, { cookie: ctx.cookie });

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool, portalSecrets: KEYS });
  dev = await h.staffUser({ email: "dev@example.com", role: "admin" });
});
afterEach(() => h.close());
after(() => pool.end());

for (const templateKey of Object.keys(SHAPE)) {
  describe(`${templateKey} portal`, () => {
    for (const [roleLabel, role] of ROLES) {
      it(`a complete ${roleLabel} registration saves every answer, submits, and then locks`, async () => {
        const ctx = await setUp(templateKey, roleLabel);
        assert.equal(ctx.roleKey, role);
        const answers = sampleAnswers(ctx.def);
        const version = await fillIn(ctx, answers);
        const stored = (await h.api.get("/api/onboarding", { cookie: ctx.cookie })).body.form.data;
        for (const [k, v] of Object.entries(answers)) assert.equal(stored[k], k === "passportNumber" || k === "panNumber" ? v.toUpperCase() : v, `stored ${k}`);
        const res = await submit(ctx, version);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.form.status, "submitted");
        // locked: no more saves, no second submit, answers unchanged
        const again = await h.api.put("/api/onboarding", { tourType: ctx.tourType, data: { ...answers, nomineeName: "Changed Name" }, currentSection: "review", version: res.body.form.version, enrolmentId: ctx.enrolmentId }, { cookie: ctx.cookie });
        assert.equal(again.status, 409);
        assert.equal(again.body.error.code, "FORM_SUBMITTED");
        assert.equal((await submit(ctx, res.body.form.version)).status, 409);
        const row = (await pool.query("SELECT data, status FROM onboarding_details WHERE id = $1", [ctx.enrolmentId])).rows[0];
        assert.equal(row.status, "submitted");
        assert.notEqual(row.data.nomineeName, "Changed Name");
      });
    }

    it("each required answer that is genuinely empty is refused by name, and the others are not blamed", async () => {
      const ctx = await setUp(templateKey, "Student");
      const answers = sampleAnswers(ctx.def);
      const required = ctx.def.sections.flatMap((s) => s.fields).filter((f) => f.required && f.type !== "derived").map((f) => f.key);
      assert.ok(required.length >= 8);
      for (const key of required) {
        await resetTables(pool);
        const c = await setUp(templateKey, "Student");
        const version = await fillIn(c, answers, { omit: key });
        const res = await submit(c, version);
        assert.equal(res.status, 422, `${key} missing`);
        assert.deepEqual(res.body.error.fields.map((f) => f.path ?? f.key), [`data.${key}`].map((p) => (res.body.error.fields[0].path ? p : key)), key);
        assert.equal(res.body.error.code, "FORM_INCOMPLETE");
      }
    });
  });
}

describe("the named fields", () => {
  for (const [label, key] of [["nominee name", "nomineeName"], ["nominee relation", "nomineeRelation"], ["meals preference", "mealPreference"], ["phone number", "phone"]]) {
    it(`an empty ${label} is rejected and a filled one passes (domestic)`, async () => {
      const ctx = await setUp("domestic_none", "Student");
      const answers = sampleAnswers(ctx.def);
      const blank = await fillIn(ctx, answers, { omit: key });
      const refused = await submit(ctx, blank);
      assert.equal(refused.status, 422);
      assert.match(JSON.stringify(refused.body.error), new RegExp(key));
      // the same registration with that answer filled in passes (sent with the submission)
      const ok = await h.api.post("/api/onboarding/submit", { version: blank, ...ACK, enrolmentId: ctx.enrolmentId, data: answers }, { cookie: ctx.cookie });
      assert.equal(ok.status, 200, JSON.stringify(ok.body));
      assert.equal(ok.body.form.data[key], answers[key]);
    });
  }
});

describe("what the review page shows is what the submission checks", () => {
  it("answers sent with the submission are validated and stored together, even if an earlier autosave never reached the server", async () => {
    const ctx = await setUp("domestic_payment", "Student");
    const answers = sampleAnswers(ctx.def);
    // only the first section ever reached the server (the reported situation)
    const first = Object.fromEntries(["fullName", "gender", "classSection", "dateOfBirth"].map((k) => [k, answers[k]]));
    const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: first, currentSection: "personal", version: null, enrolmentId: ctx.enrolmentId }, { cookie: ctx.cookie });
    assert.equal(saved.status, 200);
    const res = await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, ...ACK, enrolmentId: ctx.enrolmentId, data: answers }, { cookie: ctx.cookie });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const row = (await pool.query("SELECT data FROM onboarding_details WHERE id = $1", [ctx.enrolmentId])).rows[0];
    for (const k of ["nomineeName", "nomineeRelation", "mealPreference", "phone"]) assert.equal(row.data[k], answers[k], k);
  });

  for (const key of ["nomineeName", "nomineeRelation", "mealPreference", "phone"]) {
    it(`a genuinely empty ${key} sent with the submission is still refused, by name, and nothing is submitted`, async () => {
      const ctx = await setUp("domestic_none", "Student");
      const answers = sampleAnswers(ctx.def);
      const version = await fillIn(ctx, answers);
      const data = { ...answers };
      delete data[key];
      const res = await h.api.post("/api/onboarding/submit", { version, ...ACK, enrolmentId: ctx.enrolmentId, data }, { cookie: ctx.cookie });
      assert.equal(res.status, 422);
      assert.deepEqual(res.body.error.fields.map((f) => f.path), [`data.${key}`]);
      assert.equal((await pool.query("SELECT status FROM onboarding_details WHERE id = $1", [ctx.enrolmentId])).rows[0].status, "draft");
    });
  }

  it("a malformed answer or an unknown field sent with the submission is refused, and the old submit (no data) still works", async () => {
    const ctx = await setUp("domestic_none", "Student");
    const answers = sampleAnswers(ctx.def);
    const version = await fillIn(ctx, answers);
    const bad = await h.api.post("/api/onboarding/submit", { version, ...ACK, enrolmentId: ctx.enrolmentId, data: { ...answers, notAField: "x" } }, { cookie: ctx.cookie });
    assert.equal(bad.status, 400);
    const short = await h.api.post("/api/onboarding/submit", { version, ...ACK, enrolmentId: ctx.enrolmentId, data: { ...answers, phone: "123" } }, { cookie: ctx.cookie });
    assert.equal(short.status, 422);
    const plain = await submit(ctx, version);
    assert.equal(plain.status, 200);
  });

  it("a stale version is still a conflict even when answers are sent", async () => {
    const ctx = await setUp("domestic_none", "Student");
    const answers = sampleAnswers(ctx.def);
    const version = await fillIn(ctx, answers);
    const res = await h.api.post("/api/onboarding/submit", { version: version - 1, ...ACK, enrolmentId: ctx.enrolmentId, data: answers }, { cookie: ctx.cookie });
    assert.equal(res.status, 409);
  });
});
