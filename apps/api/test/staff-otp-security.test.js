import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

// The security rules of the Sales emailed-code sign-in (the only way a Sales account signs in: there is no Sales password).
const pool = createTestPool();
let h;
let dev;
const SEC = 1000;
const SALES = "newhire@example.com";

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
  dev = await h.staffUser({ email: "dev@example.com", role: "admin" }); // the developer (test-only fixture): adds and deactivates staff
});
afterEach(() => h.close());
after(() => pool.end());

const addSales = async (email = SALES, name = "New Hire") => (await dev.as.post("/api/admin/staff", { email, name })).body.staff;
const row = async (email) => (await pool.query("SELECT * FROM login_details WHERE email_normalized = $1 AND role != 'parent'", [email])).rows[0];
const ask = (email) => h.api.post("/api/admin/auth/otp/send", { email });
const resend = (email) => h.api.post("/api/admin/auth/otp/resend", { email });
const login = (email, code) => h.api.post("/api/admin/auth/otp/login", { email, code });
const settle = () => new Promise((r) => setTimeout(r, 60)); // background delivery
const codeFor = async (email) => {
  h.clock.advance(31 * SEC);
  assert.equal((await ask(email)).status, 200);
  await settle();
  return h.sender.last().code;
};

describe("only the mailbox owner can sign in", () => {
  it("a code for one address, a made-up code and a replayed code all fail and sign nobody in", async () => {
    await addSales();
    await addSales("other@example.com", "Other Person");
    const code = await codeFor(SALES);
    const wrongAddress = await login("other@example.com", code);
    assert.ok([400, 404].includes(wrongAddress.status), String(wrongAddress.status));
    assert.deepEqual(wrongAddress.setCookie, []);
    assert.equal((await login(SALES, "000000")).status, 400);
    assert.equal((await login(SALES, code)).status, 200);
    const replay = await login(SALES, code);
    assert.equal(replay.status, 404);
    assert.deepEqual(replay.setCookie, []);
  });

  it("a PARENT's verification for the same email (registration, login) can never sign a Sales account in", async () => {
    await addSales();
    // A parent "registration" verification for a Sales address exists, and it signs nobody in, as a Sales or a parent account.
    const parentToken = await h.verifiedToken(SALES, "registration");
    for (const body of [{ email: SALES, verificationToken: parentToken }, { email: SALES, code: parentToken }]) {
      const res = await login(SALES, body.code ?? "123456");
      assert.deepEqual(res.setCookie, []);
    }
    const asParent = await h.api.post("/api/auth/login", { email: SALES, verificationToken: parentToken });
    assert.notEqual(asParent.status, 200, "a Sales account is not a parent account either");
    assert.deepEqual(asParent.setCookie, []);
    assert.equal((await row(SALES)).sessions.length, 0);
    // The common login page's parent "login" code is never issued to a Sales address: it is answered by the Sales code flow
    // instead, so no parent verification token exists for it (see sales-common-login.test.js for the full flow).
    h.clock.advance(31 * SEC);
    assert.equal((await h.api.post("/api/email-otp/send", { email: SALES, purpose: "login" })).status, 200);
    const viaGeneric = await h.api.post("/api/email-otp/verify", { email: SALES, purpose: "login", code: "000000" });
    assert.equal(viaGeneric.body.verificationToken, undefined);
    const asParentLogin = await h.api.post("/api/auth/login", { email: SALES, verificationToken: "not-a-real-token" });
    assert.notEqual(asParentLogin.status, 200);
    assert.deepEqual(asParentLogin.setCookie, []);
    assert.equal((await row(SALES)).sessions.length, 0, "a wrong code signs nobody in");
  });

  it("the Sales code cannot be requested or checked through the generic email-code routes", async () => {
    await addSales();
    for (const path of ["/api/email-otp/send", "/api/email-otp/resend"]) {
      for (const purpose of ["staff_login", "staff_password"]) assert.equal((await h.api.post(path, { email: SALES, purpose })).status, 400, `${path} ${purpose}`);
    }
    for (const purpose of ["staff_login", "staff_password"]) {
      assert.equal((await h.api.post("/api/email-otp/verify", { email: SALES, purpose, code: "123456" })).status, 400, purpose);
    }
    assert.equal(h.sender.sent.length, 0);
  });
});

describe("deactivated, unknown and non-Sales addresses", () => {
  it("a deactivated account gets no mail and cannot sign in, with the same generic answers", async () => {
    await h.makeStaff({ email: "sam@example.com", role: "sales", name: "Sam Sales" });
    const id = (await row("sam@example.com")).id;
    await dev.as.patch(`/api/admin/staff/${id}`, { active: false });
    const before = h.sender.sent.length;
    h.clock.advance(31 * SEC);
    assert.equal((await ask("sam@example.com")).status, 200, "the same generic answer");
    await settle();
    assert.equal(h.sender.sent.length, before, "nothing is sent");
    assert.equal((await h.staffSignIn("sam@example.com")).res.status, 400);
  });

  it("deactivating after the code was sent blocks the sign-in even with the right code", async () => {
    await addSales();
    const code = await codeFor(SALES);
    await dev.as.patch(`/api/admin/staff/${(await row(SALES)).id}`, { active: false });
    const res = await login(SALES, code);
    assert.equal(res.status, 401);
    assert.deepEqual(res.setCookie, []);
    assert.equal((await row(SALES)).sessions.length, 0);
  });

  it("a parent account's email is not a Sales account: no mail, and it cannot sign in as staff", async () => {
    await h.signUp("parent@example.com");
    const before = h.sender.sent.length;
    h.clock.advance(31 * SEC);
    assert.equal((await ask("parent@example.com")).status, 200);
    await settle();
    assert.equal(h.sender.sent.length, before);
    const res = await login("parent@example.com", "000000");
    assert.equal(res.status, 400);
    assert.deepEqual(res.setCookie, []);
  });

  it("an old admin-role row gets no mail and cannot sign in: only Sales accounts are on the allowlist", async () => {
    await pool.query("INSERT INTO login_details (email_normalized, first_name, last_name, role) VALUES ('old.admin@example.com', 'Old', 'Admin', 'teacher')");
    const before = h.sender.sent.length;
    h.clock.advance(31 * SEC);
    assert.equal((await ask("old.admin@example.com")).status, 200);
    await settle();
    assert.equal(h.sender.sent.length, before);
    assert.equal((await login("old.admin@example.com", "000000")).status, 400);
  });
});

describe("the public answer never reveals who is on the Sales list", () => {
  it("ask and resend answer identically for Sales, deactivated, parent-only and unknown emails", async () => {
    await addSales();
    await addSales("off@example.com", "Switched Off");
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = 'off@example.com'");
    await h.signUp("parent@example.com");
    const baseline = h.sender.sent.length; // the parent's own registration code is not part of this
    const emails = [SALES, "off@example.com", "parent@example.com", "nobody@example.com"];
    const asked = [];
    for (const email of emails) {
      h.clock.advance(31 * SEC);
      const r = await ask(email);
      asked.push({ status: r.status, body: r.body });
    }
    for (const a of asked) assert.deepEqual(a, asked[0]);
    const resent = [];
    for (const email of emails) {
      h.clock.advance(31 * SEC);
      const r = await resend(email);
      resent.push({ status: r.status, body: r.body });
    }
    for (const r of resent) assert.deepEqual(r, resent[0]);
    await settle();
    assert.deepEqual(h.sender.sent.slice(baseline).map((m) => m.email), [SALES, SALES], "only the Sales account is mailed (ask and resend)");
  });

  it("asking again straight away is refused the same way for a Sales and an unknown email (cooldown)", async () => {
    await addSales();
    const results = [];
    for (const email of [SALES, "nobody@example.com"]) {
      h.clock.advance(31 * SEC);
      await ask(email);
      const again = await resend(email);
      results.push({ status: again.status, code: again.body.error.code });
    }
    assert.deepEqual(results[0], { status: 429, code: "RESEND_COOLDOWN" });
    assert.deepEqual(results[1], results[0]);
  });

  it("the hourly cap per address applies the same way to a Sales and an unknown email", async () => {
    await addSales();
    const outcome = async (email) => {
      const seen = [];
      for (let i = 0; i < 12; i++) {
        h.clock.advance(31 * SEC);
        const r = await (i === 0 ? ask(email) : resend(email));
        seen.push(r.status);
      }
      return seen;
    };
    const known = await outcome(SALES);
    const unknown = await outcome("nobody@example.com");
    assert.ok(known.includes(429), "the cap is reached");
    assert.deepEqual(unknown, known);
  });
});

describe("the sign-in code lifetime", () => {
  it("is offered for the configured lifetime and rejected after it, with nothing signed in", async () => {
    await addSales();
    h.clock.advance(31 * SEC);
    const asked = await ask(SALES);
    await settle();
    const { code } = h.sender.last();
    assert.equal(typeof asked.body.expiresInSeconds, "number");
    h.clock.advance((asked.body.expiresInSeconds + 5) * SEC);
    const late = await login(SALES, code);
    assert.equal(late.status, 410);
    assert.deepEqual(late.setCookie, []);
    assert.equal((await row(SALES)).sessions.length, 0);
  });
});

// Which staff routes exist, and which need a staff session.
const SALES_ONLY = [
  ["get", "/itinerary/trips"], ["get", "/trips/:id/itinerary"], ["post", "/trips/:id/itinerary"], ["patch", "/trips/:id/itinerary/:id"], ["delete", "/trips/:id/itinerary/:id"],
];
// /auth/refresh needs no access token by design: it takes the refresh cookie (its rules: auth-refresh-api.test.js).
// /auth/refresh needs no access token by design: it takes the refresh cookie (its rules: auth-refresh-api.test.js).
const PUBLIC = [["post", "/auth/otp/send"], ["post", "/auth/otp/resend"], ["post", "/auth/otp/login"], ["post", "/auth/logout"], ["post", "/auth/refresh"]];
const SIGNED_IN = [["get", "/auth/session"]];
const ZERO = "00000000-0000-4000-8000-000000000000";
const OLD_ADMIN_ADDRESSES = [
  ["get", "/schools"], ["post", "/schools"], ["patch", `/schools/${ZERO}`], ["put", `/schools/${ZERO}/logo`], ["delete", `/schools/${ZERO}/logo`], ["get", "/trips"], ["post", `/schools/${ZERO}/trips`],
  ["get", `/trips/${ZERO}`], ["patch", `/trips/${ZERO}`], ["post", `/trips/${ZERO}/status`], ["post", `/trips/${ZERO}/public-registration`], ["get", "/audit"], ["get", "/staff"], ["post", "/staff"], ["patch", `/staff/${ZERO}`],
  ["get", `/trips/${ZERO}/assignments`], ["put", `/trips/${ZERO}/assignments/${ZERO}`], ["delete", `/trips/${ZERO}/assignments/${ZERO}`], ["get", "/portal-deployments"], ["put", "/portal-deployments/domestic_none"],
];

describe("backend authorization covers every staff route", () => {
  it("every old admin address answers a signed-in Sales user 404 (it does not exist), and nobody without a staff session 401", async () => {
    await h.makeStaff({ email: "sam@example.com", role: "sales", name: "Sam Sales" });
    const sales = await h.staffSignIn("sam@example.com");
    const parent = await h.signUp("parent@example.com");
    for (const [method, path] of OLD_ADMIN_ADDRESSES) {
      const url = `/api/admin${path}`;
      const call = (o) => (method === "get" ? h.api.get(url, o) : method === "delete" ? h.api.del(url, o) : h.api[method](url, {}, o));
      assert.equal((await call({})).status, 401, `${method} ${path} anonymous`);
      assert.equal((await call({ cookie: parent.cookie })).status, 401, `${method} ${path} parent`);
      assert.equal((await call({ cookie: sales.cookie })).status, 404, `${method} ${path} sales`);
    }
  });

  it("every Sales route and every signed-in route needs a staff session", async () => {
    for (const [method, path] of SALES_ONLY) {
      const url = `/api/admin${path.replaceAll(":id", ZERO)}`;
      const res = await h.api[method](...(method === "get" ? [url] : [url, {}]));
      assert.equal(res.status, 401, `${method} ${path}`);
    }
    for (const [method, path] of SIGNED_IN.filter(([, p]) => p !== "/auth/logout")) {
      const res = await h.api[method](...(method === "get" ? [`/api/admin${path}`] : [`/api/admin${path}`, {}]));
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  });

  it("no staff route is unclassified: every declared route is in the lists above", () => {
    const files = { "src/modules/itinerary/routes.js": "", "src/modules/staff/routes.js": "/auth" };
    const declared = new Set();
    for (const [file, prefix] of Object.entries(files)) {
      for (const m of readFileSync(new URL(`../${file}`, import.meta.url), "utf8").matchAll(/router\.(get|post|put|patch|delete)\(\s*"([^"]*)"/g)) {
        declared.add(`${m[1]} ${prefix}${m[2] === "/" ? "" : m[2].replace(/:[A-Za-z]+/g, ":id")}`);
      }
    }
    const known = new Set([...SALES_ONLY, ...PUBLIC, ...SIGNED_IN].map(([m, p]) => `${m} ${p}`));
    assert.deepEqual([...declared].filter((r) => !known.has(r)), [], "classify these routes");
    assert.deepEqual([...known].filter((r) => !declared.has(r)), [], "these listed routes no longer exist");
    for (const gone of ["catalog/admin-routes.js", "live-location/staff-routes.js", "staff/admin-routes.js"]) {
      assert.ok(!existsSync(new URL(`../src/modules/${gone}`, import.meta.url)), `${gone} must not exist`);
    }
    assert.ok(readdirSync(new URL("../src/modules", import.meta.url)).includes("staff"));
  });
});
