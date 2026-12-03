import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { OpsError, createOps, parseArgs, parseTripRef } from "../src/cli/ops.js";
import { chooseTarget } from "../scripts/ops.js";
import { startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

// The developer commands: they, not a website, create schools and trips, bind a trip to its portal, and allowlist Sales
// people. The database choice is the dangerous part, so it is tested first.
const pool = createTestPool();
const HOSTS = {
  PUBLIC_BASE_URL_DOMESTIC_PAYMENT: "https://domestic-paid.example.test",
  PUBLIC_BASE_URL_DOMESTIC_NONE: "https://domestic-free.example.test",
  PUBLIC_BASE_URL_INTERNATIONAL_PAYMENT: "https://international-paid.example.test",
  PUBLIC_BASE_URL_INTERNATIONAL_NONE: "https://international-free.example.test",
};
let ops;
let lines;
const run = async (...argv) => {
  lines = [];
  await ops.run(argv.flat(), (l) => lines.push(l), { databaseName: "parents_portal_test" });
  return lines.join("\n");
};
const rejects = async (...argv) => assert.rejects(() => run(...argv), OpsError);
const trip = async (...extra) => run(["trip:create", "--school", "ABC School", "--branch", "Jaipur", "--title", "Jaipur 2027", "--type", "domestic", "--payment", "none", "--year", "2027-28", "--destination", "Jaipur", "--new-school", ...extra]);
const WORDS = "abc-school/jaipur/jaipur-2027";

beforeEach(async () => {
  await resetTables(pool);
  ops = createOps({ db: pool, env: HOSTS, user: "tester" });
});
after(() => pool.end());

describe("which database a command may touch", () => {
  const LOCAL = "postgresql://u:p@localhost:5432/parents_portal_dev";
  it("defaults to the local development database, and says so", () => {
    const t = chooseTarget(["trip:list"], { DATABASE_URL: LOCAL });
    assert.deepEqual([t.database, t.production], ["parents_portal_dev", false]);
  });
  it("refuses a database on another computer, and any local database with the wrong name, with no flag", () => {
    assert.throws(() => chooseTarget(["trip:list"], { DATABASE_URL: "postgresql://u:p@db.example.com:5432/parents_portal_dev" }), OpsError);
    assert.throws(() => chooseTarget(["trip:list"], { DATABASE_URL: "postgresql://u:p@localhost:5432/company_live" }), OpsError);
    assert.throws(() => chooseTarget(["trip:list"], {}), OpsError);
  });
  it("--test means the local test database only", () => {
    assert.equal(chooseTarget(["trip:list", "--test"], { TEST_DATABASE_URL: "postgresql://u:p@127.0.0.1:5432/parents_portal_test" }).database, "parents_portal_test");
    assert.throws(() => chooseTarget(["trip:list", "--test"], { TEST_DATABASE_URL: "postgresql://u:p@localhost:5432/parents_portal_dev" }), OpsError);
  });
  it("--production needs every one of the safeguards, and names OPS_CONFIRM_DATABASE (not the migration variable)", () => {
    const live = { DATABASE_URL: "postgresql://u:p@db.railway.internal:5432/railway" };
    for (const env of [live, { ...live, NODE_ENV: "production" }, { ...live, NODE_ENV: "production", ALLOW_PRODUCTION_DATABASE: "true" }, { ...live, NODE_ENV: "production", ALLOW_PRODUCTION_DATABASE: "true", OPS_CONFIRM_DATABASE: "wrong" }]) {
      assert.throws(() => chooseTarget(["trip:list", "--production"], env), (e) => e instanceof OpsError && !/MIGRATE_CONFIRM/.test(e.message));
    }
    const ok = chooseTarget(["trip:list", "--production"], { ...live, NODE_ENV: "production", ALLOW_PRODUCTION_DATABASE: "true", OPS_CONFIRM_DATABASE: "railway" });
    assert.deepEqual([ok.database, ok.production], ["railway", true]);
  });
  it("a live address without the flag is refused even if the other variables are set", () => {
    assert.throws(() => chooseTarget(["trip:list"], { DATABASE_URL: "postgresql://u:p@db.railway.internal:5432/railway", NODE_ENV: "production", ALLOW_PRODUCTION_DATABASE: "true", OPS_CONFIRM_DATABASE: "railway" }), OpsError);
  });
});

describe("reading the command line", () => {
  it("refuses an unknown option or a missing value, so a typo never does something else", () => {
    assert.throws(() => parseArgs(["trip:create", "--scool", "x"]), OpsError);
    assert.throws(() => parseArgs(["trip:create", "--school"]), OpsError);
    assert.deepEqual(parseArgs(["trip:create", "--school", "A B", "--new-school"]).flags, { school: "A B", "new-school": true });
  });
  it("names a trip by the last three parts of its link, from a full link too", () => {
    for (const ref of [WORDS, `/join/${WORDS}`, `https://domestic-free.example.test/join/${WORDS}`, `https://x.example/join/${WORDS}/continue`]) assert.deepEqual(parseTripRef(ref), { school: "abc-school", branch: "jaipur", trip: "jaipur-2027" });
    for (const bad of ["", "abc", "a/b", "A/B/C", "../x/y", "a/b/c/d"]) assert.throws(() => parseTripRef(bad), OpsError, bad);
  });
});

describe("schools and trips", () => {
  it("creates a draft trip (and its school, only with --new-school), and prints the address words and the portal folder", async () => {
    const out = await trip();
    assert.match(out, /Created school ABC School \(Jaipur\)/);
    assert.match(out, /Address\s+: abc-school\/jaipur\/jaipur-2027/);
    assert.match(out, /Domestic — Without Payment/);
    assert.match(out, /apps\/portal-domestic-free/);
    assert.match(out, /https:\/\/domestic-free\.example\.test\/join\/abc-school\/jaipur\/jaipur-2027/);
    const [row] = (await pool.query("SELECT status, public_registration, template_key FROM school_details")).rows;
    assert.deepEqual(row, { status: "draft", public_registration: false, template_key: "domestic_none" });
  });

  it("refuses an unknown school without --new-school (a typo must not make a second school), and bad values", async () => {
    await trip();
    await rejects("trip:create", "--school", "ABC Scool", "--branch", "Jaipur", "--title", "Goa", "--type", "domestic", "--payment", "none", "--year", "2027-28");
    assert.equal((await pool.query("SELECT count(DISTINCT school_id)::int n FROM school_details WHERE school_id IS NOT NULL")).rows[0].n, 1);
    for (const bad of [["--type", "overseas"], ["--payment", "free"], ["--year", "2027"], ["--title", ""]]) {
      await rejects("trip:create", "--school", "ABC School", "--branch", "Jaipur", "--title", "Goa", "--type", "domestic", "--payment", "none", "--year", "2027-28", ...bad);
    }
    assert.equal((await pool.query("SELECT count(*)::int n FROM school_details")).rows[0].n, 1);
  });

  it("the same school can have several trips, even of one template; each gets its own words", async () => {
    await trip();
    await run("trip:create", "--school", "ABC School", "--branch", "Jaipur", "--title", "Jaipur 2028", "--type", "domestic", "--payment", "none", "--year", "2028-29");
    const out = await run("trip:list");
    assert.match(out, /abc-school\/jaipur\/jaipur-2027/);
    assert.match(out, /abc-school\/jaipur\/jaipur-2028/);
  });

  it("prints the lines for the portal's deployment.config.js", async () => {
    await trip();
    const out = await run("trip:config", WORDS);
    for (const piece of ['school: "abc-school"', 'branch: "jaipur"', 'trip: "jaipur-2027"', 'schoolName: "ABC School"', 'tripTitle: "Jaipur 2027"', 'destination: "Jaipur"', "apps/portal-domestic-free"]) assert.ok(out.includes(piece), piece);
  });

  it("opens a trip (active, public page on) and closes it (page off) without deleting anything", async () => {
    await trip();
    await run("trip:open", WORDS);
    assert.deepEqual((await pool.query("SELECT status, public_registration FROM school_details")).rows[0], { status: "active", public_registration: true });
    await run("trip:close", WORDS);
    assert.deepEqual((await pool.query("SELECT status, public_registration FROM school_details")).rows[0], { status: "closed", public_registration: false });
    await run("trip:close", WORDS); // again: no error
    assert.equal((await pool.query("SELECT count(DISTINCT school_id)::int n FROM school_details WHERE school_id IS NOT NULL")).rows[0].n, 1);
    await rejects("trip:open", "abc-school/jaipur/nope");
  });
});

describe("binding a trip to its portal", () => {
  it("binds one trip per template; binding the next closes the previous one and keeps every record", async () => {
    await trip();
    await run("trip:create", "--school", "XYZ School", "--new-school", "--title", "Goa 2027", "--type", "domestic", "--payment", "none", "--year", "2027-28");
    await run("trip:open", WORDS);
    await run("trip:open", "xyz-school/main/goa-2027");
    await run("portal:bind", WORDS);
    assert.match(await run("portal:status"), /Domestic — Without Payment\s+abc-school\/jaipur\/jaipur-2027\s+\[active\]/);
    const second = await run("portal:bind", "xyz-school/main/goa-2027");
    assert.match(second, /closed and its public page switched off/);
    const rows = (await pool.query("SELECT trip_key AS slug, status, public_registration FROM school_details ORDER BY trip_key")).rows;
    assert.deepEqual(rows, [{ slug: "goa-2027", status: "active", public_registration: true }, { slug: "jaipur-2027", status: "closed", public_registration: false }]);
    assert.match(await run("portal:status"), /International — With Payment\s+no trip bound/);
  });
});

describe("the Sales allowlist and assignments, end to end", () => {
  let h;
  beforeEach(async () => {
    h = await startApp({ db: pool, staff: { deploymentTemplateKey: "domestic_none" } });
    await trip();
    await run("trip:create", "--school", "ABC School", "--branch", "Jaipur", "--title", "Goa 2027", "--type", "domestic", "--payment", "none", "--year", "2027-28");
  });
  afterEach(() => h.close());

  it("only an allowlisted exact email can sign in with an emailed code; others cannot", async () => {
    await run("sales:allow", "--email", "Priya.Sales@Company.example", "--name", "Priya Sales");
    const priya = await h.staffSignIn("priya.sales@company.example");
    assert.equal(priya.res.status, 200);
    assert.equal((await priya.as.get("/api/admin/itinerary/trips")).body.trips.length, 0, "no trip until one is deployed for this portal");
    const other = await h.staffSignIn("someone.else@company.example");
    assert.equal(other.res.status, 400, "no code was sent to an address that is not on the list");
    assert.deepEqual(other.res.setCookie, []);
    await rejects("sales:allow", "--email", "priya.sales@company.example", "--name", "Again");
    await rejects("sales:allow", "--email", "not-an-email", "--name", "X");
    assert.match(await run("sales:list"), /priya\.sales@company\.example\s+active\s+Priya Sales/);
  });

  it("only explicitly assigned Sales users see a trip; portal:bind + sales:assign together grant access", async () => {
    for (const [e, n] of [["a@company.example", "A"], ["b@company.example", "B"]]) {
      await run("sales:allow", "--email", e, "--name", n);
    }
    const a = await h.staffSignIn("a@company.example");
    const b = await h.staffSignIn("b@company.example");

    // Before portal:bind, no Sales user sees any trip
    assert.equal((await a.as.get("/api/admin/itinerary/trips")).body.trips.length, 0);
    assert.equal((await b.as.get("/api/admin/itinerary/trips")).body.trips.length, 0);

    // After portal:bind only, still no trips (requires explicit assignment)
    await run("portal:bind", WORDS);
    assert.equal((await a.as.get("/api/admin/itinerary/trips")).body.trips.length, 0, "portal:bind alone is not enough; assignment required");
    assert.equal((await b.as.get("/api/admin/itinerary/trips")).body.trips.length, 0);

    // A bound trip is reachable by Sales only while it is active, so open it (the real order: trip:open and portal:bind).
    await run("trip:open", WORDS);
    // After sales:assign for A only, A sees the trip but B still cannot
    await run("sales:assign", WORDS, "--email", "a@company.example");
    assert.equal((await a.as.get("/api/admin/itinerary/trips")).body.trips.length, 1, "A is assigned and deployed: sees the trip");
    assert.equal((await b.as.get("/api/admin/itinerary/trips")).body.trips.length, 0, "B not yet assigned: cannot see it");

    // A can read and write the itinerary; B cannot
    const jaipur = (await a.as.get("/api/admin/itinerary/trips")).body.trips[0];
    assert.equal((await a.as.post(`/api/admin/trips/${jaipur.id}/itinerary`, { dayNumber: 1, title: "Arrive" })).status, 201);
    assert.equal((await b.as.get(`/api/admin/trips/${jaipur.id}/itinerary`)).status, 403, "B cannot read the itinerary");

    // After assigning B too, both can see it
    await run("sales:assign", WORDS, "--email", "b@company.example");
    assert.equal((await b.as.get("/api/admin/itinerary/trips")).body.trips.length, 1, "B now assigned: sees the trip");
    assert.equal((await b.as.get(`/api/admin/trips/${jaipur.id}/itinerary`)).body.items.length, 1, "B can read the itinerary");

    // sales:unassign removes access immediately
    await run("sales:unassign", WORDS, "--email", "a@company.example");
    assert.equal((await a.as.get("/api/admin/itinerary/trips")).body.trips.length, 0, "A unassigned: no longer sees the trip");
    assert.equal((await a.as.get(`/api/admin/trips/${jaipur.id}/itinerary`)).status, 403, "A cannot access after unassign");
  });

  it("disabling a Sales user immediately revokes sessions; re-enabling allows sign-in again", async () => {
    await run("sales:allow", "--email", "c@company.example", "--name", "C");
    const before = await h.staffSignIn("c@company.example");
    assert.equal(before.res.status, 200);
    await run("sales:disable", "c@company.example");
    assert.equal((await before.as.get("/api/admin/itinerary/trips")).status, 401, "the session ended at once");
    assert.equal((await h.staffSignIn("c@company.example")).res.status, 400, "no code is sent to a disabled account");
    await run("sales:enable", "c@company.example");
    assert.equal((await h.staffSignIn("c@company.example")).res.status, 200);
  });
});

describe("removing the old admin accounts", () => {
  it("reports no admin accounts since the admin role no longer exists in the schema", async () => {
    const out = await run("admin:remove");
    assert.match(out, /There are no admin accounts/);
    assert.doesNotMatch(out, /DRY RUN/);
  });

  it("deleting needs --apply AND the database name typed; the wrong name is refused", async () => {
    await rejects("admin:remove", "--apply");
    await rejects("admin:remove", "--apply", "--confirm", "company_live");
  });

  it("the admin role does not exist in login_details and cannot be inserted", async () => {
    await assert.rejects(
      pool.query("INSERT INTO login_details (email_normalized, role, first_name, last_name) VALUES ('old.admin@example.com', 'admin', 'Old', 'Admin')"),
      /check/i,
    );
  });
});

describe("developer help", () => {
  it("prints every command and never mentions a password argument", async () => {
    const out = await run("help");
    for (const c of ["trip:create", "trip:open", "trip:close", "trip:config", "portal:bind", "portal:status", "sales:allow", "sales:disable", "sales:enable", "sales:assign", "sales:unassign", "admin:remove", "audit:list"]) assert.ok(out.includes(c), c);
    assert.doesNotMatch(out, /--password/);
  });
  it("an unknown command is refused in plain words", async () => {
    await rejects("trip:delete", WORDS);
  });
});
