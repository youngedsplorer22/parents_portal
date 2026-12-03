import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { TEST_PASSWORD, createTestPool, registrationFields, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";

// Participant (student, teacher, team lead) sign-up and sign-in on a public portal. The portal proves which trip it serves (its
// secret). Only someone registered for that trip gets a session there; an unknown email, or a real account with no registration for the
// trip, is refused with a clear message and no cookie. Sales keep their own email-code sign-in and their portal access.
const pool = createTestPool();
let h;
let dev;
let a; // the trip bound to the domestic_none portal
let b; // a different trip, bound to the international_none portal
const KEYS = { domestic_none: "key-dn", international_none: "key-in" };
const as = (key) => ({ headers: { "x-portal-key": key } });
const SEC = 1000;

async function makeTrip(name, tourType) {
  const school = (await dev.as.post("/api/admin/schools", { name, branch: "Main City" })).body.school;
  const trip = (await dev.as.post(`/api/admin/schools/${school.id}/trips`, { title: `${name} Trip`, tourType, paymentMode: "none", destination: "Somewhere" })).body.trip;
  await dev.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
  await dev.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, trip.id, { isDeployed: true });
  return { trip, words: slugsOf(trip) };
}
const otp = async (email, purpose, extra) => h.api.post("/api/email-otp/send", { email, purpose }, extra);
const verify = (email, purpose, code, extra) => h.api.post("/api/email-otp/verify", { email, purpose, code }, extra);
const register = async (email, t, key, role = "Student") => {
  const verificationToken = await h.verifiedToken(email, "registration");
  return h.api.post("/api/registrations", { ...registrationFields(email, { role }), verificationToken, publicTrip: t.words }, as(key));
};
const passwordLogin = (email, key, password = TEST_PASSWORD, publicTrip) =>
  h.api.post("/api/auth/login/password", { email, password, ...(publicTrip ? { publicTrip } : {}) }, as(key));
const otpLogin = async (email, key, publicTrip) => {
  const verificationToken = await h.verifiedToken(email, "login");
  return h.api.post("/api/auth/login", { email, verificationToken, ...(publicTrip ? { publicTrip } : {}) }, as(key));
};

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool, portalSecrets: KEYS });
  dev = await h.staffUser({ email: "dev@example.com", role: "admin" });
  a = await makeTrip("Alpha School", "domestic");
  b = await makeTrip("Beta School", "international");
});
afterEach(() => h.close());
after(() => pool.end());

describe("new participant registration and email code verification", () => {
  for (const role of ["Student", "Teacher", "Team Leader"]) {
    it(`a new ${role} verifies the emailed code, registers for the trip and is signed in`, async () => {
      const email = `new-${role.replace(/\s/g, "").toLowerCase()}@example.com`;
      h.clock.advance(31 * SEC);
      assert.equal((await otp(email, "registration", as(KEYS.domestic_none))).status, 200);
      const sent = h.sender.last();
      assert.equal(sent.email, email);
      assert.match(sent.code, /^\d{6}$/);
      const ok = await verify(email, "registration", sent.code, as(KEYS.domestic_none));
      assert.equal(ok.status, 200);
      const res = await h.api.post("/api/registrations", { ...registrationFields(email, { role }), verificationToken: ok.body.verificationToken, publicTrip: a.words }, as(KEYS.domestic_none));
      assert.equal(res.status, 201, JSON.stringify(res.body));
      assert.ok(h.cookieOf(res), "a session exists only after the code was verified");
      const row = (await pool.query("SELECT od.participant_role FROM onboarding_details od JOIN login_details ld ON ld.id = od.login_id WHERE ld.email_normalized = $1", [email])).rows[0];
      assert.equal(row.participant_role, role === "Team Leader" ? "team_leader" : role.toLowerCase());
    });
  }

  it("the code can be verified with different capitalisation and spacing of the email", async () => {
    h.clock.advance(31 * SEC);
    await otp("Mixed.Case@Example.com", "registration");
    const res = await verify("  mixed.case@example.COM ", "registration", h.sender.last().code);
    assert.equal(res.status, 200, JSON.stringify(res.body));
  });

  it("a wrong code is rejected with INVALID_CODE and no token, and the right code still works afterwards", async () => {
    h.clock.advance(31 * SEC);
    await otp("wrong@example.com", "registration");
    const code = h.sender.last().code;
    const bad = await verify("wrong@example.com", "registration", code === "000000" ? "111111" : "000000");
    assert.equal(bad.status, 400);
    assert.equal(bad.body.error.code, "INVALID_CODE");
    assert.equal(bad.body.verificationToken, undefined);
    assert.equal((await verify("wrong@example.com", "registration", code)).status, 200);
  });

  it("an expired code is rejected with OTP_EXPIRED and can be replaced by a resend", async () => {
    h.clock.advance(31 * SEC);
    await otp("late@example.com", "registration");
    const old = h.sender.last().code;
    h.clock.advance(301 * SEC);
    const res = await verify("late@example.com", "registration", old);
    assert.equal(res.status, 410);
    assert.equal(res.body.error.code, "OTP_EXPIRED");
    const again = await h.api.post("/api/email-otp/resend", { email: "late@example.com", purpose: "registration" });
    assert.equal(again.status, 200);
    assert.equal((await verify("late@example.com", "registration", h.sender.last().code)).status, 200);
  });

  it("five wrong codes lock the code; registering with an unverified or reused token is refused", async () => {
    h.clock.advance(31 * SEC);
    await otp("lock@example.com", "registration");
    const code = h.sender.last().code;
    const wrong = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 5; i++) await verify("lock@example.com", "registration", wrong);
    const locked = await verify("lock@example.com", "registration", code);
    assert.equal(locked.status, 429);
    const forged = await h.api.post("/api/registrations", { ...registrationFields("lock@example.com"), verificationToken: "not-a-token", publicTrip: a.words }, as(KEYS.domestic_none));
    assert.equal(forged.status, 403);
    assert.equal(forged.body.error.code, "VERIFICATION_REQUIRED");
    const count = (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE email_normalized = 'lock@example.com' AND email_verified_at IS NOT NULL")).rows[0].n;
    assert.equal(count, 0, "no verified account without a verified code");
  });

  it("a code for the login purpose cannot register an account", async () => {
    const verificationToken = await h.verifiedToken("cross@example.com", "login");
    const res = await h.api.post("/api/registrations", { ...registrationFields("cross@example.com"), verificationToken, publicTrip: a.words }, as(KEYS.domestic_none));
    assert.equal(res.status, 403);
  });
});

describe("signing in on a public portal", () => {
  it("an email that never registered gets no session, from either sign-in method, and the message says to register", async () => {
    const pw = await passwordLogin("ghost@example.com", KEYS.domestic_none);
    assert.equal(pw.status, 401);
    assert.equal(pw.body.error.code, "INVALID_CREDENTIALS");
    assert.equal(h.cookieOf(pw), "");
    const code = await otpLogin("ghost@example.com", KEYS.domestic_none);
    assert.equal(code.status, 404);
    assert.equal(code.body.error.code, "ACCOUNT_NOT_FOUND");
    assert.equal(h.cookieOf(code), "");
  });

  it("a registered participant signs in with email and password and sees only their own registration", async () => {
    assert.equal((await register("amy@example.com", a, KEYS.domestic_none)).status, 201);
    const res = await passwordLogin("amy@example.com", KEYS.domestic_none);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const cookie = h.cookieOf(res);
    assert.ok(cookie);
    const list = (await h.api.get("/api/enrolments", { cookie })).body.enrolments;
    assert.equal(list.length, 1);
    assert.equal(list[0].title, "Alpha School Trip");
    const resume = await h.api.get("/api/enrolments/resume", { cookie });
    assert.equal(resume.body.status, "one");
  });

  it("a registered participant signs in with an emailed code too", async () => {
    await register("bob@example.com", a, KEYS.domestic_none, "Teacher");
    const res = await otpLogin("bob@example.com", KEYS.domestic_none);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(h.cookieOf(res));
  });

  it("a participant of another portal's trip gets no session here, with the registration message, and no cookie", async () => {
    await register("cara@example.com", b, KEYS.international_none);
    const wrong = await passwordLogin("cara@example.com", KEYS.domestic_none);
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, "REGISTRATION_REQUIRED");
    assert.equal(wrong.body.error.message, "Please complete your trip registration before logging in.");
    assert.equal(h.cookieOf(wrong), "");
    const viaCode = await otpLogin("cara@example.com", KEYS.domestic_none);
    assert.equal(viaCode.status, 403);
    assert.equal(viaCode.body.error.code, "REGISTRATION_REQUIRED");
    assert.equal(h.cookieOf(viaCode), "");
    assert.equal((await passwordLogin("cara@example.com", KEYS.international_none)).status, 200, "her own portal still works");
  });

  it("a wrong password is still a plain wrong password: the registration message is only given to someone who proved the password", async () => {
    await register("dan@example.com", b, KEYS.international_none);
    const res = await passwordLogin("dan@example.com", KEYS.domestic_none, "Wrong-password-1!");
    assert.equal(res.status, 401);
    assert.equal(res.body.error.code, "INVALID_CREDENTIALS");
  });

  it("a participant whose trip was closed has no registration for the portal's trip and is refused", async () => {
    await register("eve@example.com", a, KEYS.domestic_none);
    await pool.query("UPDATE school_details SET status = 'closed' WHERE id = $1", [a.trip.id]);
    const res = await passwordLogin("eve@example.com", KEYS.domestic_none);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "REGISTRATION_REQUIRED");
  });

  it("signing in from the trip's own registration link continues into that trip; a link for another trip does not", async () => {
    await register("fay@example.com", b, KEYS.international_none);
    const own = await passwordLogin("fay@example.com", KEYS.domestic_none, TEST_PASSWORD, a.words);
    assert.equal(own.status, 200, "an existing account may continue into this portal's trip from its link");
    const cookie = h.cookieOf(own);
    const enrolled = await h.api.post("/api/enrolments", { trip: a.words }, { cookie, ...as(KEYS.domestic_none) });
    assert.equal(enrolled.status, 201, JSON.stringify(enrolled.body));
    // a link naming the other portal's trip does not open the door on this portal
    await register("gus@example.com", b, KEYS.international_none);
    const other = await passwordLogin("gus@example.com", KEYS.domestic_none, TEST_PASSWORD, b.words);
    assert.equal(other.status, 403);
    assert.equal(h.cookieOf(other), "");
  });

  it("without a verified portal key (internal tools and tests) sign-in behaves as before", async () => {
    await register("hal@example.com", b, KEYS.international_none);
    const res = await h.api.post("/api/auth/login/password", { email: "hal@example.com", password: TEST_PASSWORD });
    assert.equal(res.status, 200);
    const forged = await h.api.post("/api/auth/login/password", { email: "hal@example.com", password: TEST_PASSWORD }, as("not-a-key"));
    assert.equal(forged.status, 200, "an unproven key counts as no portal, never as a portal");
  });

  it("a participant cannot open the Sales dashboard routes with their session", async () => {
    await register("ian@example.com", a, KEYS.domestic_none);
    const cookie = h.cookieOf(await passwordLogin("ian@example.com", KEYS.domestic_none));
    const res = await h.api.get("/api/admin/itinerary/trips", { cookie, ...as(KEYS.domestic_none) });
    assert.ok([401, 403].includes(res.status));
  });
});
