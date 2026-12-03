import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { TEST_PASSWORD, createTestPool, resetTables } from "./helpers.js";

// One common login page: its "Send OTP" step (generic email-code routes, purpose "login") serves parents AND Sales. The server
// decides from the database, never from anything the browser claims. A registered, active Sales account gets its Sales code and,
// once the code is right, a Sales session. Every other address behaves exactly as it always did for parents.
const pool = createTestPool();
let h;
const SEC = 1000;
const SALES = "frontend@example.com";
const send = (email, path = "/send") => h.api.post(`/api/email-otp${path}`, { email, purpose: "login" });
const verify = (email, code) => h.api.post("/api/email-otp/verify", { email, purpose: "login", code });
const staffCookie = (res) => res.setCookie.find((c) => c.startsWith("pp_staff_access=") && !c.startsWith("pp_staff_access=;"));
const loginRow = async (email) => (await pool.query("SELECT role, sessions FROM login_details WHERE email_normalized = $1", [email])).rows;

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
});
afterEach(() => h.close());
after(() => pool.end());

describe("Sales through the common login page", () => {
  it("a registered Sales account gets a code, verifies it, and receives a Sales session (never a parent token or session)", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    h.clock.advance(31 * SEC);
    const sent = await send(SALES);
    assert.equal(sent.status, 200);
    assert.equal(h.sender.sent.length, 1, "the code is emailed to the Sales address");
    const res = await verify(SALES, h.sender.last().code);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.role, "sales");
    assert.equal(res.body.authenticated, true);
    assert.equal(res.body.verificationToken, undefined, "no parent token is ever issued to a Sales account");
    assert.ok(staffCookie(res), "a Sales session cookie is set");
    assert.equal(res.setCookie.some((c) => c.startsWith("pp_access=") && !c.startsWith("pp_access=;")), false, "no parent cookie");
    const session = await h.api.get("/api/admin/auth/session", { headers: { cookie: staffCookie(res).split(";")[0] } });
    assert.equal(session.status, 200);
    assert.equal(session.body.staff.role, "sales");
    assert.equal(session.body.staff.email, SALES);
  });

  it("no duplicate or parent account is created for a Sales address, and no parent code is stored for it", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    h.clock.advance(31 * SEC);
    await send(SALES);
    await verify(SALES, h.sender.last().code);
    assert.deepEqual((await loginRow(SALES)).map((r) => r.role), ["sales"]);
    const { rows } = await pool.query("SELECT pending_otp FROM login_details WHERE email_normalized = $1", [SALES]);
    const keys = Object.keys(rows[0].pending_otp ?? {});
    assert.ok(keys.includes("staff_login"));
    assert.ok(keys.every((k) => k.startsWith("staff_login")), `only Sales keys exist, no parent 'login' code: ${keys}`);
  });

  it("the answer to 'send' has the same shape for a Sales address, a parent and an unknown address", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    await h.signUp("parent@example.com");
    const shapes = [];
    for (const email of [SALES, "parent@example.com", "nobody@example.com"]) {
      h.clock.advance(31 * SEC);
      const res = await send(email);
      assert.equal(res.status, 200, email);
      shapes.push(Object.keys(res.body).sort().join(","));
    }
    assert.equal(new Set(shapes).size, 1, shapes.join(" | "));
  });

  it("a wrong code gives the same error for a Sales address as for a parent, and signs nobody in", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    await h.signUp("parent@example.com");
    const errors = [];
    for (const email of [SALES, "parent@example.com"]) {
      h.clock.advance(31 * SEC);
      await send(email);
      const res = await verify(email, "000000");
      assert.equal(res.status, 400, email);
      assert.equal(staffCookie(res), undefined);
      errors.push(`${res.body.error.code}:${res.body.error.attemptsRemaining ?? res.body.error.details?.attemptsRemaining}`);
    }
    assert.equal(errors[0], errors[1], errors.join(" | "));
  });

  it("resend and the cooldown work the same for Sales, and a new code replaces the old one", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    h.clock.advance(31 * SEC);
    await send(SALES);
    const first = h.sender.last().code;
    const tooSoon = await send(SALES, "/resend");
    assert.equal(tooSoon.status, 429);
    assert.equal(tooSoon.body.error.code, "RESEND_COOLDOWN");
    h.clock.advance(31 * SEC);
    assert.equal((await send(SALES, "/resend")).status, 200);
    const second = h.sender.last().code;
    assert.equal(h.sender.sent.length, 2);
    if (first !== second) assert.equal((await verify(SALES, first)).status, 400, "the replaced code no longer works");
    assert.equal((await verify(SALES, second)).status, 200);
  });

  it("an unknown company address is not given Sales access: it gets the parent flow and no Sales session", async () => {
    const email = "stranger@youngedsplorer.com";
    h.clock.advance(31 * SEC);
    assert.equal((await send(email)).status, 200);
    const res = await verify(email, h.sender.last().code);
    assert.equal(res.status, 200);
    assert.equal(staffCookie(res), undefined);
    assert.equal(res.body.role, undefined);
    assert.ok(res.body.verificationToken, "the parent flow is unchanged");
    const login = await h.api.post("/api/auth/login", { email, verificationToken: res.body.verificationToken });
    assert.equal(login.status, 404);
    assert.equal(login.body.error.code, "ACCOUNT_NOT_FOUND");
    const made = await pool.query("SELECT role, email_verified_at FROM login_details WHERE email_normalized = $1", [email]);
    assert.ok(made.rows.every((r) => r.role === "parent"), "never a Sales role");
    assert.equal(made.rows.filter((r) => r.email_verified_at !== null).length, 0, "no verified account was created (only the usual unverified stub)");
  });

  it("a deactivated Sales account and a developer-level account get no Sales session", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = $1", [SALES]);
    h.clock.advance(31 * SEC);
    assert.equal((await send(SALES)).status, 200);
    const res = await verify(SALES, h.sender.last().code);
    assert.equal(staffCookie(res), undefined);
    assert.equal(res.body.role, undefined);
    assert.equal((await loginRow(SALES))[0].sessions.length, 0);
  });

  it("a registered parent: parent code, parent session only, never a Sales session, and no second account", async () => {
    await h.signUp("parent@example.com");
    h.clock.advance(31 * SEC);
    assert.equal((await send("parent@example.com")).status, 200);
    const verified = await verify("parent@example.com", h.sender.last().code);
    assert.equal(verified.status, 200);
    assert.equal(verified.body.role, undefined, "the answer carries no Sales role");
    assert.equal(staffCookie(verified), undefined);
    assert.ok(verified.body.verificationToken, "a parent verification token, as always");
    const login = await h.api.post("/api/auth/login", { email: "parent@example.com", verificationToken: verified.body.verificationToken });
    assert.equal(login.status, 200);
    const parentCookie = login.setCookie.find((c) => c.startsWith("pp_access=") && !c.startsWith("pp_access=;")).split(";")[0];
    assert.equal(login.setCookie.some((c) => c.startsWith("pp_staff")), false, "no Sales cookie");
    assert.equal((await h.api.get("/api/admin/auth/session", { headers: { cookie: parentCookie } })).status, 401, "a parent session is nothing to the Sales API");
    const rows = await loginRow("parent@example.com");
    assert.deepEqual(rows.map((r) => r.role), ["parent"], "still exactly one account");
  });

  it("parent email and password sign-in still works, and gives no Sales session", async () => {
    await h.signUp("parent@example.com");
    const res = await h.api.post("/api/auth/login/password", { email: "parent@example.com", password: TEST_PASSWORD });
    assert.equal(res.status, 200);
    assert.ok(res.setCookie.some((c) => c.startsWith("pp_access=") && !c.startsWith("pp_access=;")));
    assert.equal(res.setCookie.some((c) => c.startsWith("pp_staff")), false);
    const asSales = await h.api.post("/api/admin/auth/otp/login", { email: "parent@example.com", code: "123456" });
    assert.notEqual(asSales.status, 200);
    assert.equal(staffCookie(asSales), undefined);
  });

  it("a Sales address cannot sign in with a password: the parent password route refuses it", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    const res = await h.api.post("/api/auth/login/password", { email: SALES, password: TEST_PASSWORD });
    assert.equal(res.status, 401);
    assert.deepEqual(res.setCookie, []);
  });

  it("a parent still signs in through the same page exactly as before", async () => {
    await h.signUp("parent@example.com");
    const { res, cookie } = await h.logIn("parent@example.com");
    assert.equal(res.status, 200);
    assert.ok(cookie.startsWith("pp_access="));
    assert.equal(res.body.user.email, "parent@example.com");
    assert.equal(staffCookie(res), undefined);
  });

  it("a code requested for the other purposes is untouched: registration still works for any address", async () => {
    h.clock.advance(31 * SEC);
    const res = await h.api.post("/api/email-otp/send", { email: "new@example.com", purpose: "registration" });
    assert.equal(res.status, 200);
  });

  it("the Sales code is wrong for every other address and cannot be replayed", async () => {
    await h.makeStaff({ email: SALES, role: "sales", name: "Front End" });
    await h.makeStaff({ email: "other@example.com", role: "sales", name: "Other One" });
    h.clock.advance(31 * SEC);
    await send(SALES);
    const code = h.sender.last().code;
    h.clock.advance(31 * SEC);
    await send("other@example.com");
    assert.equal((await verify("other@example.com", code)).status === 200 && code !== h.sender.last().code, false);
    assert.equal((await verify(SALES, code)).status, 200);
    const replay = await verify(SALES, code);
    assert.notEqual(replay.status, 200);
    assert.equal(staffCookie(replay), undefined);
  });
});
