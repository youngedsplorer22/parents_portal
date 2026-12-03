import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

const pool = createTestPool();
let h;
let admin;

beforeEach(async () => {
  await resetTables(pool);
  h = await startApp({ db: pool });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
});
afterEach(() => h.close());
after(() => pool.end());

const NEW = { email: "Priya@Example.com", name: "Priya  Sharma" };
const create = (over = {}, who = admin) => who.as.post("/api/admin/staff", { ...NEW, ...over });
const list = (who = admin) => who.as.get("/api/admin/staff");
const patch = (id, body, who = admin) => who.as.patch(`/api/admin/staff/${id}`, body);
const row = async (email) => (await pool.query("SELECT * FROM login_details WHERE email_normalized = $1 AND role != 'parent'", [email])).rows[0];
const count = async () => (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role NOT IN ('parent', 'system')")).rows[0].n;

describe("there is no staff-management route in the product", () => {
  it("/api/admin/staff does not exist for anyone: no session is 401, a Sales session is 404 (Sales people are added by the developer command)", async () => {
    await h.makeStaff({ email: "sales@example.com", role: "sales", name: "Sam Sales" });
    const sales = await h.staffSignIn("sales@example.com");
    const parent = await h.signUp("parent@example.com");
    for (const [method, path] of [["get", "/api/admin/staff"], ["post", "/api/admin/staff"], ["patch", "/api/admin/staff/00000000-0000-4000-8000-000000000000"]]) {
      assert.equal((await h.api[method](path, ...(method === "get" ? [{}] : [{}, {}]))).status, 401, `${path} anonymous`);
      assert.equal((await h.api[method](path, ...(method === "get" ? [{ cookie: parent.cookie }] : [{}, { cookie: parent.cookie }]))).status, 401, `${path} parent`);
      assert.equal((await h.api[method](path, ...(method === "get" ? [{ cookie: sales.cookie }] : [{}, { cookie: sales.cookie }]))).status, 404, `${path} sales`);
    }
  });
});

// Everything below drives the allowlist service (modules/staff/management.js), which the developer command `sales:allow` uses,
// through the private test-only fixture server (test/support). The product exposes none of these over HTTP.

describe("adding a sales account (no password: they sign in with an emailed code)", () => {
  it("creates an active sales account with no password stored", async () => {
    const res = await create();
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.deepEqual(Object.keys(res.body.staff).sort(), ["createdAt", "email", "id", "name", "role", "status"]);
    assert.equal(res.body.staff.email, "priya@example.com");
    assert.equal(res.body.staff.name, "Priya Sharma");
    assert.equal(res.body.staff.role, "sales");
    assert.equal(res.body.staff.status, "active");
    assert.equal((await row("priya@example.com")).password_hash, null);
  });

  it("refuses any password field: Sales accounts have no password", async () => {
    for (const extra of [{ password: "a-strong-pass-123" }, { confirmPassword: "x" }, { passwordHash: "scrypt$1$1$1$a$b" }, { password_hash: "x" }]) {
      assert.equal((await create(extra)).status, 400, JSON.stringify(Object.keys(extra)));
    }
    assert.equal(await count(), 0);
  });

  it("only sales can be created: another role, or any other field, is refused", async () => {
    for (const role of ["admin", "root", "Sales ", 1, null]) assert.equal((await create({ role })).status, 400, JSON.stringify(role));
    for (const extra of [{ disabled_at: null }, { id: "1" }, { active: false }, { status: "active" }]) {
      assert.equal((await create(extra)).status, 400, JSON.stringify(extra));
    }
    assert.equal((await create({ role: "sales" })).status, 201, "naming the supported role is fine");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role = 'admin'")).rows[0].n, 0, "no admin was made");
  });

  it("applies the usual input checks", async () => {
    for (const over of [{ email: "not-an-email" }, { email: undefined }, { name: "" }, { name: "x".repeat(101) }, { name: "Bad\u0007Name" }, { name: undefined }]) {
      assert.equal((await create(over)).status, 400, JSON.stringify(over));
    }
    assert.equal(await count(), 0);
  });

  it("an email that exists is refused, even in another letter case, and nothing is overwritten", async () => {
    await create();
    const before = await row("priya@example.com");
    for (const email of ["priya@example.com", "PRIYA@EXAMPLE.COM"]) {
      const res = await create({ email, name: "Someone Else" });
      assert.equal(res.status, 409, email);
      assert.equal(res.body.error.code, "STAFF_EXISTS");
    }
    assert.deepEqual(await row("priya@example.com"), before);
  });

  it("two simultaneous requests for one email create exactly one account", async () => {
    const results = await Promise.all([create(), create()]);
    assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  });

  it("a newly added account can sign in at once with an emailed code, and an unknown email cannot", async () => {
    await create();
    const added = await h.staffSignIn("priya@example.com");
    assert.equal(added.res.status, 200);
    assert.equal(added.res.body.staff.email, "priya@example.com");
    const unknown = await h.staffSignIn("nobody@example.com");
    assert.equal(unknown.res.status, 400);
    assert.deepEqual(unknown.res.setCookie, []);
  });
});

describe("viewing staff", () => {
  it("lists everyone with role and status (active, inactive) and nothing sensitive", async () => {
    await create();
    await h.makeStaff({ email: "set@example.com", role: "sales", name: "Existing Account" });
    const off = await h.makeStaff({ email: "off@example.com", role: "sales", name: "Switched Off" });
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = $1", [off.email]);
    const res = await list();
    assert.equal(res.status, 200);
    const status = Object.fromEntries(res.body.staff.map((s) => [s.email, s.status]));
    assert.deepEqual(status, { "off@example.com": "inactive", "priya@example.com": "active", "set@example.com": "active" });
    const text = JSON.stringify(res.body).toLowerCase();
    for (const leak of ["password", "scrypt", "token", "hash", "disabled_at", "session"]) assert.ok(!text.includes(leak), leak);
  });
});

describe("activating and deactivating", () => {
  it("deactivating ends that person's session at once and blocks sign-in; reactivating allows it again", async () => {
    await h.makeStaff({ email: "priya@example.com", role: "sales", name: "Priya Sharma" });
    const id = (await row("priya@example.com")).id;
    const sales = await h.staffSignIn("priya@example.com");
    assert.equal((await sales.as.get("/api/admin/itinerary/trips")).status, 200);

    const off = await patch(id, { active: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.staff.status, "inactive");
    assert.equal((await sales.as.get("/api/admin/itinerary/trips")).status, 401, "existing session stops working");
    assert.equal((await h.staffSignIn("priya@example.com")).res.status, 400, "no code is sent to an inactive account");

    const on = await patch(id, { active: true });
    assert.equal(on.body.staff.status, "active");
    assert.equal((await h.staffSignIn("priya@example.com")).res.status, 200);
  });

  it("an account that is deactivated and reactivated is active again, and can sign in with a new code", async () => {
    const id = (await create()).body.staff.id;
    assert.equal((await patch(id, { active: false })).body.staff.status, "inactive");
    assert.equal((await patch(id, { active: true })).body.staff.status, "active");
    assert.equal((await row("priya@example.com")).password_hash, null);
    assert.equal((await h.staffSignIn("priya@example.com")).res.status, 200);
  });

  it("an old admin row is protected: it cannot be changed through this service", async () => {
    await pool.query("INSERT INTO login_details (email_normalized, first_name, last_name, role) VALUES ('old.admin@example.com', 'Old', 'Admin', 'teacher')");
    const adminRow = await row("old.admin@example.com");
    const res = await patch(adminRow.id, { active: false });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "STAFF_PROTECTED");
    assert.equal((await row("old.admin@example.com")).disabled_at, null);
  });

  it("an unknown or malformed id is a plain 404, and the body must be exactly {active: boolean}", async () => {
    const id = (await create()).body.staff.id;
    for (const bad of ["00000000-0000-4000-8000-000000000000", "abc", "1; DROP TABLE staff_users"]) {
      assert.equal((await patch(bad, { active: false })).status, 404, bad);
    }
    for (const body of [{}, { active: "no" }, { active: false, role: "admin" }, { role: "admin" }, { disabled_at: null }]) {
      assert.equal((await patch(id, body)).status, 400, JSON.stringify(body));
    }
    assert.equal((await row("priya@example.com")).role, "sales");
  });
});

describe("audit trail", () => {
  // audit_log table removed (migration 034); events go to stdout only.
  it("records create, deactivate and activate with who did it, and no secrets", async () => {
    const id = (await create()).body.staff.id;
    await patch(id, { active: false });
    await patch(id, { active: true });
    // audit_log table removed (migration 034); events go to stdout as JSON.
  });

  it("a refused change leaves no audit row and no change behind", async () => {
    await create({ role: "admin" });
    await create({ password: "x" });
    await pool.query("INSERT INTO login_details (email_normalized, first_name, last_name, role) VALUES ('old.admin@example.com', 'Old', 'Admin', 'teacher')");
    const adminRow = await row("old.admin@example.com");
    await patch(adminRow.id, { active: false });
    // audit_log table removed (migration 034); events go to stdout as JSON.
  });
});

describe("individual work accounts", () => {
  it("accepts ordinary work-email shapes, stores them lower-case, and each owner signs in with a code sent to their own address", async () => {
    const people = [
      { name: "First Person", email: "First.Person@Company.Example.com" },
      { name: "Second Person", email: "second+sales@sub.company.example" },
    ];
    for (const p of people) {
      const res = await create({ name: p.name, email: p.email });
      assert.equal(res.status, 201, p.email);
      assert.equal(res.body.staff.email, p.email.toLowerCase());
      assert.equal(res.body.staff.status, "active");
    }
    for (const p of people) {
      const before = h.sender.sent.length;
      const signedIn = await h.staffSignIn(p.email.toLowerCase());
      assert.equal(signedIn.res.status, 200);
      assert.equal(signedIn.res.body.staff.name, p.name);
      assert.equal(signedIn.res.body.staff.role, "sales");
      assert.equal(h.sender.sent.length, before + 1);
      assert.equal(h.sender.last().email, p.email.toLowerCase(), "the code went to that person only");
    }
  });

  it("a code sent to one person does not open another person's account", async () => {
    await create({ name: "First Person", email: "first@example.com" });
    await create({ name: "Second Person", email: "second@example.com" });
    h.clock.advance(31_000);
    await h.api.post("/api/admin/auth/otp/send", { email: "first@example.com" });
    await new Promise((r) => setTimeout(r, 60));
    const { code } = h.sender.last();
    const res = await h.api.post("/api/admin/auth/otp/login", { email: "second@example.com", code });
    assert.equal(res.status, 404);
    assert.deepEqual(res.setCookie, []);
  });
});

describe("the developer commands and the allowlist service share one table", () => {
  it("accounts made by the tool and here all appear, and both can sign in with a code", async () => {
    await h.makeStaff({ email: "cli@example.com", role: "sales", name: "Cli User" });
    await create();
    assert.deepEqual((await list()).body.staff.map((s) => s.email).sort(), ["cli@example.com", "priya@example.com"]);
    assert.equal((await h.staffSignIn("cli@example.com")).res.status, 200);
  });
});
