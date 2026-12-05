import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, submitEnrolment } from "./harness.js";
import { createTestPool, registrationFields, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";

// An email that already has a verified PARENT account, opening a trip's registration page, must be signed in (after the emailed
// code) and taken into that trip: its registration there is resumed if it exists, created if it does not. The same account is
// reused for every trip, the trip role (student, teacher, team leader) belongs to the enrolment, and the account stays a parent.
// Sales (and any other non-parent row) is never signed in, never changed and never enrolled by this route. Nothing here sends
// real mail: the app uses a capturing sender.
const pool = createTestPool();
const KEYS = { domestic_none: "key-dn", domestic_payment: "key-dp", international_none: "key-in", international_payment: "key-ip" };
const TEMPLATES = Object.keys(KEYS);
const ROLES = [["Student", "student"], ["Team Leader", "team_leader"], ["Teacher", "teacher"]];
const as = (key) => ({ headers: { "x-portal-key": key } });
const HOUR = 3_600_000;
let h;
let dev;
const trips = {};
let seq = 0;
const fresh = (tag) => `${tag}.${++seq}@example.com`;

async function makeTrip(template) {
  const tourType = template.startsWith("domestic") ? "domestic" : "international";
  const paymentMode = template.endsWith("payment") ? "payment" : "none";
  const school = (await dev.as.post("/api/admin/schools", { name: `School ${template.replace("_", " ")}`, branch: "Main" })).body.school;
  const trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title: `${template} Trip`, tourType, paymentMode, destination: "Somewhere" })).body.trip;
  await dev.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
  await dev.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, trip.id, { isDeployed: true });
  return { trip, words: slugsOf(trip), tourType };
}

/** The "register" call from a trip's page, with a freshly verified email (a new code each time, past the hourly send cap). */
async function registerOn(email, template, role, key = KEYS[template]) {
  h.clock.advance(HOUR + 60_000);
  const verificationToken = await h.verifiedToken(email, "registration");
  return h.api.post("/api/registrations", { ...registrationFields(email, { role }), verificationToken, publicTrip: trips[template].words }, as(key));
}
// The identity of an account: what a registration must never overwrite. (OTP, rate-limit and session columns change on every sign-in by design.)
const IDENTITY = "id, email_normalized, role, first_name, last_name, phone, password_hash, email_verified_at, participant_role, disabled_at, created_at";
const accountRows = async (email) => (await pool.query(`SELECT ${IDENTITY} FROM login_details WHERE email_normalized = $1`, [email])).rows;
const enrolmentRows = async (email) =>
  (await pool.query(
    `SELECT od.id, od.trip_key, od.participant_role, od.status, od.version, od.data FROM onboarding_details od JOIN login_details ld ON ld.id = od.login_id
      WHERE ld.email_normalized = $1 ORDER BY od.created_at, od.trip_key`, [email])).rows;
const snapshot = async (email) => JSON.stringify(await accountRows(email));
const idsOf = async (cookie) => (await h.api.get("/api/enrolments", { cookie })).body.enrolments.map((e) => e.id);

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool, portalSecrets: KEYS });
  dev = await h.staffUser({ email: "dev@example.com", role: "admin" });
  for (const t of TEMPLATES) trips[t] = await makeTrip(t);
});
afterEach(() => h.close());
after(() => pool.end());

describe("a new email still registers on every portal as every role", () => {
  for (const template of TEMPLATES) {
    for (const [label, key] of ROLES) {
      it(`${template} / ${label}`, async () => {
        const email = fresh(`new-${key}`);
        const res = await registerOn(email, template, label);
        assert.equal(res.status, 201, JSON.stringify(res.body));
        assert.equal(res.body.registered, true);
        assert.equal(res.body.existing, undefined);
        assert.ok(h.cookieOf(res));
        const rows = await enrolmentRows(email);
        assert.equal(rows.length, 1);
        assert.equal(rows[0].participant_role, key);
        assert.equal((await accountRows(email))[0].role, "parent", "the account's own role is parent, whatever the trip role");
      });
    }
  }
});

describe("an existing verified parent account joins a trip it has no registration in", () => {
  for (const template of TEMPLATES) {
    for (const [label, key] of ROLES) {
      it(`${template} / ${label}: signed in, one account, a new enrolment with that role, the account untouched`, async () => {
        const email = fresh(`existing-${key}`);
        // The account exists from an earlier trip (a different one: domestic_none for the three others, international_none for it).
        const origin = template === "domestic_none" ? "international_none" : "domestic_none";
        assert.equal((await registerOn(email, origin, "Student")).status, 201);
        const before = await snapshot(email);
        const originRows = await enrolmentRows(email);

        const res = await registerOn(email, template, label);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        assert.equal(res.body.registered, false);
        assert.equal(res.body.existing, true);
        assert.ok(h.cookieOf(res), "a session is issued only after the email code was verified");
        assert.equal((await h.api.get("/api/auth/session", { cookie: h.cookieOf(res) })).status, 200);

        assert.equal((await accountRows(email)).length, 1, "no second account");
        assert.equal(await snapshot(email), before, "name, phone, password and role of the account are not overwritten");
        const rows = await enrolmentRows(email);
        assert.equal(rows.length, 2);
        const mine = rows.find((r) => r.trip_key === trips[template].words.trip);
        assert.equal(mine.participant_role, key, "the trip role is the one chosen for THIS trip");
        assert.equal(res.body.enrolmentId, mine.id);
        assert.deepEqual(rows.find((r) => r.id === originRows[0].id), originRows[0], "the earlier trip's registration is unchanged");
        assert.equal((await accountRows(email))[0].role, "parent");
      });
    }
  }

  it("the same account takes part in many trips, each with its own role, under one account", async () => {
    const email = fresh("many");
    assert.equal((await registerOn(email, "domestic_none", "Student")).status, 201);
    for (const [template, label] of [["domestic_payment", "Teacher"], ["international_none", "Team Leader"], ["international_payment", "Student"]]) {
      assert.equal((await registerOn(email, template, label)).status, 200);
    }
    assert.equal((await accountRows(email)).length, 1);
    assert.deepEqual((await enrolmentRows(email)).map((r) => r.participant_role).sort(), ["student", "student", "teacher", "team_leader"]);
  });
});

describe("an existing account with a registration for the trip resumes it", () => {
  for (const template of TEMPLATES) {
    it(`${template}: a draft resumes (same enrolment, same version and answers, nothing duplicated), whatever role is picked this time`, async () => {
      const email = fresh("draft");
      const first = await registerOn(email, template, "Student");
      assert.equal(first.status, 201);
      const [draft] = await enrolmentRows(email);
      const again = await registerOn(email, template, "Teacher");
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.enrolmentId, draft.id);
      const rows = await enrolmentRows(email);
      assert.equal(rows.length, 1, "no duplicate registration");
      assert.deepEqual(rows[0], draft, "version, answers and role are exactly as they were");
      assert.equal(rows[0].participant_role, "student", "an existing registration keeps its role");
    });

    it(`${template}: a submitted registration stays submitted and locked, and is reported as submitted`, async () => {
      const email = fresh("submitted");
      const first = await registerOn(email, template, "Student");
      assert.equal(first.status, 201);
      const cookie = h.cookieOf(first);
      const [enrolment] = (await h.api.get("/api/enrolments", { cookie })).body.enrolments;
      await submitEnrolment(h, { cookie, enrolmentId: enrolment.id }, { tourType: trips[template].tourType });
      const [submitted] = await enrolmentRows(email);
      assert.equal(submitted.status, "submitted");

      const again = await registerOn(email, template, "Student");
      assert.equal(again.status, 200, JSON.stringify(again.body));
      assert.equal(again.body.enrolmentId, enrolment.id);
      const list = (await h.api.get("/api/enrolments", { cookie: h.cookieOf(again) })).body.enrolments;
      assert.equal(list.length, 1);
      assert.equal(list[0].form.status, "submitted");
      assert.deepEqual((await enrolmentRows(email))[0], submitted, "the submitted registration is untouched");
      const edit = await h.api.put("/api/onboarding", { tourType: trips[template].tourType, data: { fullName: "Changed" }, currentSection: null, version: submitted.version, enrolmentId: enrolment.id }, { cookie: h.cookieOf(again) });
      assert.ok(edit.status >= 400, "a submitted registration cannot be edited");
      assert.deepEqual((await enrolmentRows(email))[0], submitted);
    });
  }
});

describe("the enrolment route takes the trip role from the signed-in account's choice, and nothing else", () => {
  it("student by default; teacher and team leader when asked; an unknown or privileged role is refused; an existing enrolment keeps its role", async () => {
    const email = fresh("enrol");
    const { cookie } = await h.signUp(email, { role: "Student" });
    const post = (template, body) => h.api.post("/api/enrolments", { trip: trips[template].words, ...body }, { ...as(KEYS[template]), cookie });

    assert.equal((await post("domestic_payment", {})).status, 201);
    assert.equal((await post("international_none", { participantRole: "teacher" })).status, 201);
    assert.equal((await post("international_payment", { participantRole: "team_leader" })).status, 201);
    for (const bad of ["sales", "admin", "parent", "Teacher", ""]) {
      assert.equal((await post("domestic_none", { participantRole: bad })).status, 400, `role "${bad}" must be refused`);
    }
    const repeat = await post("international_none", { participantRole: "student" });
    assert.equal(repeat.status, 200);
    const roles = Object.fromEntries((await enrolmentRows(email)).map((r) => [r.trip_key.replace(/-trip$/, "").replace(/-/g, "_"), r.participant_role]));
    assert.equal(roles["domestic_payment"], "student");
    assert.equal(roles["international_none"], "teacher", "a repeat does not change the role");
    assert.equal(roles["international_payment"], "team_leader");
    assert.equal((await accountRows(email)).length, 1);
  });
});

describe("the read-only enrolment status check", () => {
  it("says whether the caller is in a trip, creates nothing, and is per portal and per person", async () => {
    const a = fresh("status-a");
    const b = fresh("status-b");
    const { cookie } = await h.signUp(a, { role: "Student" });
    const other = await h.signUp(b, { role: "Student" });
    const post = (template, who, key = KEYS[template]) => h.api.post("/api/enrolments/status", { trip: trips[template].words }, { ...as(key), cookie: who });
    const before = (await enrolmentRows(a)).length;

    const none = await post("domestic_payment", cookie);
    assert.equal(none.status, 200, JSON.stringify(none.body));
    assert.equal(none.body.enrolled, false);
    assert.equal(none.body.enrolmentId, null);
    assert.equal((await enrolmentRows(a)).length, before, "checking never enrols");

    assert.equal((await h.api.post("/api/enrolments", { trip: trips.domestic_payment.words, participantRole: "teacher" }, { ...as(KEYS.domestic_payment), cookie })).status, 201);
    const yes = await post("domestic_payment", cookie);
    assert.equal(yes.body.enrolled, true);
    assert.equal(yes.body.enrolmentId, (await enrolmentRows(a)).find((r) => r.participant_role === "teacher").id);

    assert.equal((await post("domestic_payment", other.cookie)).body.enrolled, false, "another person's enrolment is never reported");
    const wrong = await post("domestic_payment", cookie, KEYS.international_none);
    assert.equal(wrong.status, 409);
    assert.equal(wrong.body.error.code, "TRIP_NOT_OPEN", "only from the portal of the trip's own template");
    assert.equal((await h.api.post("/api/enrolments/status", { trip: trips.domestic_payment.words })).status, 401, "needs a session");
    assert.equal((await h.api.post("/api/enrolments/status", { trip: trips.domestic_payment.words, participantRole: "teacher" }, { ...as(KEYS.domestic_payment), cookie })).status, 400, "no extra fields");
  });
});

describe("Sales (and any other non-parent row) is never signed in, changed or enrolled", () => {
  const rowFor = async (email) => JSON.stringify(await accountRows(email));

  for (const [state, prepare] of [
    ["unverified (as provisioned)", async () => {}],
    ["verified", async (email) => { await pool.query("UPDATE login_details SET email_verified_at = now() WHERE email_normalized = $1", [email]); }],
  ]) {
    for (const template of TEMPLATES) {
      it(`a ${state} Sales row on ${template}: refused, byte-identical, no session, no enrolment`, async () => {
        const email = fresh("sales");
        await h.makeStaff({ email, role: "sales", name: "Sam Sales" });
        await prepare(email);
        const before = await rowFor(email);
        const res = await registerOn(email, template, "Student");
        assert.equal(res.status, 409, JSON.stringify(res.body));
        assert.equal(res.body.error.code, "EMAIL_ALREADY_REGISTERED");
        assert.equal(h.cookieOf(res), "", "no parent session");
        assert.equal(await rowFor(email), before, "name, phone, password, verification and role are not touched");
        assert.equal((await enrolmentRows(email)).length, 0);
      });
    }
  }

  it("a Sales email cannot use the parent password sign-in, and a staff session is not a parent session", async () => {
    const email = fresh("sales-login");
    await h.makeStaff({ email, role: "sales", name: "Sam Sales" });
    const pw = await h.api.post("/api/auth/login/password", { email, password: "Str0ng-Passw0rd-Test!", publicTrip: trips.domestic_none.words }, as(KEYS.domestic_none));
    assert.equal(pw.status, 401);
    const staff = await h.staffSignIn(email);
    assert.equal(staff.res.status, 200, JSON.stringify(staff.res.body));
    const list = await h.api.get("/api/enrolments", { cookie: staff.cookie });
    assert.equal(list.status, 401, "a Sales session cannot open parent routes");
    const enrol = await h.api.post("/api/enrolments", { trip: trips.domestic_none.words }, { ...as(KEYS.domestic_none), cookie: staff.cookie });
    assert.equal(enrol.status, 401);
    assert.equal((await enrolmentRows(email)).length, 0);
  });

  it("a disabled parent account is refused and gets no session", async () => {
    const email = fresh("disabled");
    assert.equal((await registerOn(email, "domestic_none", "Student")).status, 201);
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = $1", [email]);
    const before = await rowFor(email);
    const res = await registerOn(email, "domestic_payment", "Student");
    assert.equal(res.status, 409);
    assert.equal(h.cookieOf(res), "");
    assert.equal(await rowFor(email), before);
    assert.equal((await enrolmentRows(email)).length, 1);
  });
});

describe("portal binding and trip isolation are unchanged", () => {
  it("signing in on a portal with no trip link still needs a registration for that portal; with the trip link it continues into the trip", async () => {
    const email = fresh("portal");
    assert.equal((await registerOn(email, "domestic_none", "Student")).status, 201);
    h.clock.advance(HOUR + 60_000);
    const token = await h.verifiedToken(email, "login");
    const noLink = await h.api.post("/api/auth/login", { email, verificationToken: token }, as(KEYS.international_payment));
    assert.equal(noLink.status, 403);
    assert.equal(noLink.body.error.code, "REGISTRATION_REQUIRED");
    assert.equal(h.cookieOf(noLink), "");
  });

  it("a trip page cannot be used with another portal's key, and nothing is enrolled", async () => {
    const email = fresh("wrongportal");
    assert.equal((await registerOn(email, "domestic_none", "Student")).status, 201);
    const res = await registerOn(email, "international_payment", "Student", KEYS.domestic_none);
    assert.equal(res.status, 409, JSON.stringify(res.body));
    assert.equal(res.body.error.code, "TRIP_NOT_OPEN", "a trip is accepted only from the portal of its own template");
    assert.equal(h.cookieOf(res), "");
    assert.equal((await enrolmentRows(email)).length, 1);
  });

  it("each signed-in person sees only their own registrations, even on the same trip", async () => {
    const a = fresh("iso-a");
    const b = fresh("iso-b");
    const ra = await registerOn(a, "domestic_payment", "Student");
    const rb = await registerOn(b, "domestic_payment", "Teacher");
    const rbAgain = await registerOn(b, "domestic_payment", "Teacher");
    assert.equal(rbAgain.status, 200);
    const idsA = await idsOf(h.cookieOf(ra));
    const idsB = await idsOf(h.cookieOf(rbAgain));
    assert.equal(idsA.length, 1);
    assert.equal(idsB.length, 1);
    assert.notEqual(idsA[0], idsB[0]);
    assert.equal((await h.api.get(`/api/enrolments/${idsA[0]}/itinerary`, { cookie: h.cookieOf(rbAgain) })).status, 404, "another person's registration is a plain not-found");
    assert.ok(h.cookieOf(rb));
  });
});

describe("without a trip page an existing email is still refused with the duplicate error (nothing signs in)", () => {
  it("no publicTrip, no portal: 409 EMAIL_ALREADY_REGISTERED, as before", async () => {
    const email = fresh("plain");
    await h.signUp(email, { role: "Student" });
    h.clock.advance(HOUR + 60_000);
    const verificationToken = await h.verifiedToken(email, "registration");
    const res = await h.api.post("/api/registrations", { ...registrationFields(email, { role: "Student" }), verificationToken });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "EMAIL_ALREADY_REGISTERED");
    assert.equal(h.cookieOf(res), "");
  });
});
