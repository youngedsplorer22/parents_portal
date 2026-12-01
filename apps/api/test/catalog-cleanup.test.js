import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { CleanupRefusedError, removeSchool, removeTrip, reviewCatalog } from "../src/modules/catalog/cleanup.js";
import { assertCleanupTarget, main } from "../scripts/catalog-cleanup.js";
import { startApp, validAnswers } from "./harness.js";
import { ACK, createTestPool, registrationFields, resetTables, slugsOf } from "./helpers.js";

const pool = createTestPool();
let h;
let admin;
let actor;
beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  actor = { id: null, email: "cli:tester", role: "admin" }; // a developer running the cleanup: there is no admin account
});
afterEach(() => h.close());
after(() => pool.end());

const school = async (name) => (await admin.as.post("/api/admin/schools", { name })).body.school;
const trip = async (s, title, publish = false) => {
  const t = (await admin.as.post(`/api/admin/schools/${s.id}/trips`, { title, tourType: "domestic", paymentMode: "none" })).body.trip;
  if (publish) {
    await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "active" });
    await admin.as.post(`/api/admin/trips/${t.id}/public-registration`, { enabled: true });
  }
  return t;
};
const count = async (sql) => (await pool.query(sql)).rows[0].n;
async function registerFor(t, email, { submit = false } = {}) {
  const verificationToken = await h.verifiedToken(email, "registration");
  const res = await h.api.post("/api/registrations", { ...registrationFields(email, { role: "Student" }), verificationToken, publicTrip: slugsOf(t) });
  const cookie = h.cookieOf(res);
  const { school, branch, trip: tripKey } = slugsOf(t);
  const enrolmentId = (await pool.query(
    `SELECT od.id FROM onboarding_details od
      JOIN login_details ld ON ld.id = od.login_id
      WHERE ld.email_normalized = $1 AND od.school_key = $2 AND od.branch_key = $3 AND od.trip_key = $4`,
    [email, school, branch, tripKey],
  )).rows[0].id;
  const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data: submit ? validAnswers("domestic", "student") : {}, currentSection: "review", version: null, enrolmentId }, { cookie });
  if (submit) await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId, ...ACK }, { cookie });
}

describe("reviewing schools and trips for cleanup (read only)", () => {
  it("lists every school and trip with what depends on them, and changes nothing", async () => {
    const used = await school("Used School");
    const t1 = await trip(used, "Live Trip", true);
    await registerFor(t1, "p@example.com", { submit: true });
    const unused = await school("Unused School");
    await trip(unused, "Empty Trip");
    const before = await count("SELECT count(*)::int AS n FROM audit_log");

    const review = await reviewCatalog(pool);
    const u = review.find((s) => s.name === "Used School");
    assert.equal(u.removable, false);
    assert.deepEqual(u.trips[0].dependencies, { enrolments: 1, links: 0, itineraryItems: 0, bound: 0, auditEntries: 0 });
    assert.match(u.blockers[0], /1 trip registration\(s\)/);
    const e = review.find((s) => s.name === "Unused School");
    assert.equal(e.removable, true);
    assert.equal(e.trips[0].removable, true);
    assert.equal(await count("SELECT count(*)::int AS n FROM audit_log"), before);
  });

  it("a non-revoked access link blocks removal", async () => {
    const s = await school("Linked School");
    const t = await trip(s, "Linked Trip");
    await pool.query("UPDATE school_details SET access_links = jsonb_build_object('link1', jsonb_build_object('token_hint', 'abcd', 'expires_at', (now() + interval '1 day')::text)) WHERE id = $1", [t.id]);
    const review = await reviewCatalog(pool);
    assert.deepEqual(review[0].trips[0].blockers, ["1 non-revoked access link(s)"]);
  });
});

describe("removing", () => {
  it("an unused trip is removed; its audit history is kept and the removal is recorded", async () => {
    const s = await school("Test School");
    const t = await trip(s, "Test Trip");
    await removeTrip(pool, actor, t.id);
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 0);
    const { rows } = await pool.query("SELECT action FROM audit_log WHERE entity_id = $1 ORDER BY id", [t.id]);
    assert.deepEqual(rows.map((r) => r.action), ["trip.create", "trip.delete"]);
  });

  it("a trip with a registration, draft, submission or signature is refused, never cascaded", async () => {
    const s = await school("Busy School");
    const t = await trip(s, "Busy Trip", true);
    await registerFor(t, "p@example.com");
    await assert.rejects(removeTrip(pool, actor, t.id), (err) => err instanceof CleanupRefusedError && /linked data/.test(err.message));
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 1);
    assert.equal(await count("SELECT count(*)::int AS n FROM onboarding_details"), 1);
    assert.equal(await count("SELECT count(*)::int AS n FROM login_details WHERE role = 'parent'"), 1);
  });

  it("a school is removed with its trips only when every trip is unused, all or nothing", async () => {
    const s = await school("Mixed School");
    await trip(s, "Empty Trip");
    const busy = await trip(s, "Busy Trip", true);
    await registerFor(busy, "p@example.com", { submit: true });
    await assert.rejects(removeSchool(pool, actor, s.id), CleanupRefusedError);
    assert.equal(await count(`SELECT count(*)::int AS n FROM school_details WHERE school_id = '${s.id}'`), 2, "the empty trip was not removed either");
    assert.equal((await pool.query("SELECT signature_name FROM onboarding_details")).rows[0].signature_name, "Asha Rao");

    const clean = await school("Clean School");
    await trip(clean, "A");
    await trip(clean, "B");
    await pool.query("UPDATE school_details SET school_logo_data = $2, school_logo_type = 'image/png', school_logo_updated_at = clock_timestamp() WHERE school_key = $1", [clean.slug, Buffer.alloc(32, 1)]);
    const res = await removeSchool(pool, actor, clean.id);
    assert.equal(res.trips.length, 2);
    assert.equal(await count(`SELECT count(*)::int AS n FROM school_details WHERE school_id = '${s.id}'`), 2, "mixed school still intact");
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details WHERE school_logo_data IS NOT NULL"), 0);
    const { rows } = await pool.query("SELECT action FROM audit_log WHERE action LIKE '%.delete' ORDER BY id");
    assert.deepEqual(rows.map((r) => r.action), ["trip.delete", "trip.delete", "school.delete"]);
  });

  it("a registration made after the review still blocks the removal (checked again, with the rows locked)", async () => {
    const s = await school("Race School");
    const t = await trip(s, "Race Trip", true);
    const review = await reviewCatalog(pool);
    assert.equal(review[0].trips[0].removable, true);
    await registerFor(t, "late@example.com");
    await assert.rejects(removeTrip(pool, actor, t.id), CleanupRefusedError);
    assert.equal(await count("SELECT count(*)::int AS n FROM onboarding_details"), 1);
  });
});

describe("the cleanup command", () => {
  it("only ever runs against local parents_portal_dev: never the test database, never a remote one", () => {
    assert.throws(() => assertCleanupTarget(process.env.TEST_DATABASE_URL)); // rejects for wrong name or wrong host (Railway)
    assert.throws(() => assertCleanupTarget("postgres://u:p@db.example.com:5432/parents_portal_dev"), /localhost/);
    assert.doesNotThrow(() => assertCleanupTarget("postgres://u:p@localhost:5432/parents_portal_dev"));
  });

  it("refuses to start against the test database, before touching anything", async () => {
    await assert.rejects(main(["review"], { env: { DATABASE_URL: process.env.TEST_DATABASE_URL }, out: () => {} }));
  });

  it("is a dry run without --confirm, needs --by, and refuses linked records", async () => {
    const s = await school("Dry School");
    const t = await trip(s, "Dry Trip");
    const busy = await trip(s, "Busy Trip", true);
    await registerFor(busy, "p@example.com");
    const lines = [];
    const run = (argv) => main(argv, { env: { DATABASE_URL: "postgres://x@localhost/parents_portal_dev" }, out: (l) => lines.push(l), makePool: () => wrap(pool) });
    assert.equal(await run(["remove-trip", t.id, "--by", "admin@example.com"]), 0);
    assert.match(lines.join("\n"), /Dry run only\. Nothing was changed/);
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 2);
    await assert.rejects(run(["remove-trip", t.id, "--confirm"]), /--by/);
    assert.equal(await run(["remove-trip", busy.id, "--by", "admin@example.com", "--confirm"]), 2);
    assert.match(lines.join("\n"), /Refused: 1 trip registration/);
    assert.equal(await run(["remove-trip", t.id, "--by", "admin@example.com", "--confirm"]), 0);
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 1);
  });
});

/** The test pool, minus end(): the command ends its pool, and the test still needs this one. */
const wrap = (p) => ({ query: (...a) => p.query(...a), connect: () => p.connect(), end: async () => {} });

describe("cleanup refuses trips that Sales or a portal depend on", () => {
  it("refuses a trip that has itinerary items or a portal binding (it says why, and removes nothing)", async () => {
    const s = await school("Itinerary School");
    const t = await trip(s, "Itinerary Trip");
    await pool.query("UPDATE school_details SET itinerary = '[{\"day\":1,\"title\":\"Arrive\"}]' WHERE id = $1", [t.id]);
    await assert.rejects(removeTrip(pool, actor, t.id), (err) => err instanceof CleanupRefusedError && /itinerary item/.test(err.blockers.join()));
    await pool.query("UPDATE school_details SET itinerary = NULL WHERE id = $1", [t.id]);
    await pool.query("UPDATE school_details SET is_deployed = true WHERE id = $1", [t.id]);
    await assert.rejects(removeTrip(pool, actor, t.id), (err) => err instanceof CleanupRefusedError && /bound to a portal/.test(err.blockers.join()));
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 1);
    await pool.query("UPDATE school_details SET is_deployed = false WHERE id = $1", [t.id]);
    await removeTrip(pool, actor, t.id);
    assert.equal(await count("SELECT count(*)::int AS n FROM school_details"), 0);
  });
});
