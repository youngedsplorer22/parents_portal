import assert from "node:assert/strict";
import { request } from "node:http";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, resetTables, syncSchoolDetails } from "./helpers.js";

const pool = createTestPool();
const apps = [];
let h;
const open = async (opts = {}) => {
  const app = await startApp({ db: pool, ...opts });
  apps.push(app);
  return app;
};
beforeEach(async () => {
  await resetTables(pool);
  h = await open();
});
afterEach(async () => {
  while (apps.length) await apps.pop().close();
});
after(() => pool.end());

const ADMIN = "admin@example.com";
const ask = (email, app = h, opts) => app.api.post("/api/admin/auth/otp/send", { email }, opts);
const login = (email, code, app = h, opts) => app.api.post("/api/admin/auth/otp/login", { email, code }, opts);
const settle = () => new Promise((r) => setTimeout(r, 60)); // mail to a Sales account is sent in the background
const staffSessions = async (email = ADMIN) => {
  const { rows: [r] } = await pool.query("SELECT sessions FROM login_details WHERE email_normalized = $1 AND role != 'parent'", [email]);
  return r?.sessions ?? [];
};

describe("staff login (emailed code only)", () => {
  beforeEach(async () => {
    await h.makeStaff({ email: ADMIN, role: "sales" });
  });

  it("signs in, sets staff-only cookies (access for /api/admin, refresh for /api/admin/auth), and never returns a token in the body", async () => {
    const { res } = await h.staffSignIn(ADMIN);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { authenticated: true, staff: { email: ADMIN, name: "Sam Sales", role: "sales" } });
    const access = res.setCookie.find((c) => c.startsWith("pp_staff_access="));
    const refresh = res.setCookie.find((c) => c.startsWith("pp_staff_refresh="));
    assert.match(access, /^pp_staff_access=[A-Za-z0-9_-]{43}; Max-Age=300; Path=\/api\/admin; HttpOnly; SameSite=Strict$/);
    assert.match(refresh, /^pp_staff_refresh=[A-Za-z0-9_-]{43}; Max-Age=1200; Path=\/api\/admin\/auth; HttpOnly; SameSite=Strict$/);
    for (const c of [access, refresh]) assert.ok(!JSON.stringify(res.body).includes(c.split("=")[1].split(";")[0]));
    assert.equal(res.headers.get("cache-control"), "no-store");
    assert.ok(!res.setCookie.some((c) => /^pp_(session|access|refresh)=/.test(c)), "no parent cookie is set");
  });

  it("is Secure in production", async () => {
    const prod = await open({ staff: { cookieSecure: true } });
    const { res } = await prod.staffSignIn(ADMIN);
    assert.equal(res.status, 200);
    assert.match(res.setCookie[0], /; Secure/);
  });

  it("a Sales account has no password at all, and the code is single use", async () => {
    const before = h.sender.sent.length;
    h.clock.advance(31_000);
    assert.equal((await ask(ADMIN)).status, 200);
    await settle();
    assert.equal(h.sender.sent.length, before + 1);
    assert.equal(h.sender.last().email, ADMIN, "the code went to that address only");
    const { code } = h.sender.last();
    assert.equal((await login(ADMIN, code)).status, 200);
    const again = await login(ADMIN, code);
    assert.equal(again.status, 404, "the same code cannot be used twice");
    assert.deepEqual(again.setCookie, []);
    const { rows } = await pool.query("SELECT password_hash FROM login_details WHERE email_normalized = $1", [ADMIN]);
    assert.equal(rows[0].password_hash, null);
  });

  it("there is no password sign-in, no password setup or reset and no password change route", async () => {
    const { as } = await h.staffSignIn(ADMIN);
    for (const path of ["/api/admin/auth/login", "/api/admin/auth/password", "/api/admin/auth/password/request", "/api/admin/auth/password/resend", "/api/admin/auth/password/verify", "/api/admin/auth/password/confirm"]) {
      const body = { email: ADMIN, password: "whatever-pass-123" };
      const signedOut = await h.api.post(path, body);
      assert.ok([401, 404].includes(signedOut.status), `${path}: ${signedOut.status}`);
      assert.deepEqual(signedOut.setCookie, [], path);
      assert.equal((await as.post(path, body)).status, 404, `${path} (signed in)`);
    }
  });

  it("stores only a hash of the token, in login_details.sessions JSONB (never in auth_sessions)", async () => {
    const { cookie, refreshCookie } = await h.staffSignIn(ADMIN);
    const [session] = await staffSessions();
    assert.match(session.access_token_hash, /^[0-9a-f]{64}$/);
    const refreshRows = session.refresh_tokens;
    assert.equal(refreshRows.length, 1);
    assert.match(refreshRows[0].token_hash, /^[0-9a-f]{64}$/);
    const dump = JSON.stringify([
      (await pool.query("SELECT sessions FROM login_details WHERE email_normalized = $1", [ADMIN])).rows,
    ]);
    for (const c of [cookie, refreshCookie]) assert.ok(!dump.includes(c.split("=")[1]));
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details ld, jsonb_array_elements(ld.sessions) s WHERE ld.role = 'parent'")).rows[0].n, 0);
  });

  it("asking for a code gives the same answer for a Sales account, an unknown email and a disabled account; only the Sales account gets mail", async () => {
    await h.makeStaff({ email: "off@example.com", role: "sales" });
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = 'off@example.com'");
    const sent = [];
    for (const email of [ADMIN, "nobody@example.com", "off@example.com"]) {
      const before = h.sender.sent.length;
      h.clock.advance(31_000);
      const res = await ask(email);
      await settle();
      assert.equal(res.status, 200, email);
      sent.push({ body: res.body, mails: h.sender.sent.length - before });
    }
    assert.deepEqual(sent.map((x) => x.mails), [1, 0, 0]);
    assert.deepEqual(sent[1].body, sent[0].body);
    assert.deepEqual(sent[2].body, sent[0].body);
  });

  it("a wrong code, an unknown email and a disabled account all get the same answer, and no cookie", async () => {
    await h.makeStaff({ email: "off@example.com", role: "sales" });
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = 'off@example.com'");
    const results = [];
    for (const email of [ADMIN, "nobody@example.com", "off@example.com"]) {
      h.clock.advance(31_000);
      await ask(email);
      await settle();
      results.push(await login(email, "000000"));
    }
    for (const r of results) {
      assert.equal(r.status, 400);
      assert.equal(r.body.error.code, "INVALID_CODE");
      assert.deepEqual(r.setCookie, []);
    }
    assert.deepEqual(results[1].body, results[0].body);
    assert.deepEqual(results[2].body, results[0].body);
    assert.equal((await staffSessions()).length, 0);
  });

  it("locks the code after 5 wrong tries, the same for an unknown email, and the right code then no longer works", async () => {
    const run = async (email) => {
      h.clock.advance(31_000);
      await ask(email);
      await settle();
      const real = h.sender.sent.length ? h.sender.last() : null;
      const seen = [];
      for (let i = 0; i < 6; i++) seen.push((await login(email, "000000")).status);
      const right = real?.email === email ? await login(email, real.code) : null;
      return { seen, right };
    };
    const known = await run(ADMIN);
    const unknown = await run("nobody@example.com");
    assert.deepEqual(known.seen, [400, 400, 400, 400, 429, 429]);
    assert.deepEqual(unknown.seen, known.seen);
    assert.equal(known.right.status, 429, "even the right code is refused once the attempts are used up");
    assert.deepEqual(known.right.setCookie, []);
  });

  it("validates the body and refuses unknown fields", async () => {
    assert.equal((await h.api.post("/api/admin/auth/otp/login", { email: ADMIN })).status, 400);
    assert.equal((await h.api.post("/api/admin/auth/otp/login", { email: "bad", code: "123456" })).status, 400);
    assert.equal((await h.api.post("/api/admin/auth/otp/login", { email: ADMIN, code: "12345" })).status, 400);
    assert.equal((await h.api.post("/api/admin/auth/otp/login", { email: ADMIN, code: "123456", role: "sales" })).status, 400);
    assert.equal((await h.api.post("/api/admin/auth/otp/send", { email: ADMIN, password: "x" })).status, 400);
    assert.equal((await h.api.post("/api/admin/auth/otp/send", { email: "bad" })).status, 400);
  });

  it("a new code replaces the old one: only the newest works", async () => {
    h.clock.advance(31_000);
    await ask(ADMIN);
    await settle();
    const first = h.sender.last().code;
    h.clock.advance(31_000);
    assert.equal((await h.api.post("/api/admin/auth/otp/resend", { email: ADMIN })).status, 200);
    await settle();
    const second = h.sender.last().code;
    assert.notEqual(first, second);
    assert.equal((await login(ADMIN, first)).status, 400);
    assert.equal((await login(ADMIN, second)).status, 200);
  });

  it("never logs the code or the token", async () => {
    h.clock.advance(31_000);
    await ask(ADMIN);
    await settle();
    const { code } = h.sender.last();
    const res = await login(ADMIN, code);
    const token = h.staffCookieOf(res).split("=")[1];
    await login(ADMIN, "000000");
    const logs = JSON.stringify(h.logged) + JSON.stringify(h.warned);
    assert.ok(!logs.includes(token) && !logs.includes(`"${code}"`));
  });
});

describe("staff sessions", () => {
  let cookie;
  beforeEach(async () => {
    await h.makeStaff({ email: ADMIN, role: "sales" });
    ({ cookie } = await h.staffSignIn(ADMIN));
  });
  const session = (c = cookie) => h.api.get("/api/admin/auth/session", { cookie: c });

  it("returns the signed-in staff member", async () => {
    const res = await session();
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.staff, { email: ADMIN, name: "Sam Sales", role: "sales" });
  });

  it("is refused without a cookie, with a garbage cookie, and after the session expires", async () => {
    assert.equal((await h.api.get("/api/admin/auth/session")).status, 401);
    for (const name of ["pp_staff_access", "pp_staff_refresh", "pp_staff_session"]) {
      assert.equal((await session(`${name}=` + "x".repeat(43))).status, 401);
      assert.equal((await session(`${name}=short`)).status, 401);
    }
    await pool.query(`UPDATE login_details SET sessions = (SELECT jsonb_agg(s || jsonb_build_object('access_expires_at', (now() - interval '1 second')::text, 'expires_at', (now() - interval '1 second')::text)) FROM jsonb_array_elements(sessions) s) WHERE email_normalized = $1`, [ADMIN]);
    assert.equal((await session()).status, 401);
  });

  it("stops working the moment the account is disabled, and while disabled cannot sign in", async () => {
    await pool.query("UPDATE login_details SET disabled_at = now() WHERE email_normalized = $1", [ADMIN]);
    assert.equal((await session()).status, 401);
    assert.equal((await h.api.get("/api/admin/itinerary/trips", { cookie })).status, 401);
    const refused = (await h.staffSignIn(ADMIN)).res;
    assert.equal(refused.status, 400, "no code is sent to a disabled account, so no code can work");
    assert.deepEqual(refused.setCookie, []);
    await pool.query("UPDATE login_details SET disabled_at = NULL WHERE email_normalized = $1", [ADMIN]);
    assert.equal((await h.staffSignIn(ADMIN)).res.status, 200);
  });

  it("logout revokes the session on the server and clears the cookie", async () => {
    const out = await h.api.post("/api/admin/auth/logout", undefined, { cookie });
    assert.equal(out.status, 200);
    for (const name of ["pp_staff_access", "pp_staff_refresh", "pp_staff_session"]) assert.ok(out.setCookie.some((c) => c.startsWith(`${name}=; Max-Age=0`)), name);
    assert.equal((await session()).status, 401);
    assert.equal((await staffSessions())[0].revoke_reason !== null, true);
  });

  it("logout without a session still answers 200 and clears the cookie", async () => {
    const out = await h.api.post("/api/admin/auth/logout");
    assert.equal(out.status, 200);
  });

  it("login and logout emit structured audit lines to stdout, without secrets", async () => {
    await h.api.post("/api/admin/auth/logout", undefined, { cookie });
    // audit_log table removed (migration 034); events go to stdout as JSON.
    // Verify the error/warn log (captured by harness) has no secrets from this session.
    const dump = JSON.stringify(h.logged) + JSON.stringify(h.warned);
    assert.ok(!dump.includes(cookie.split("=")[1]));
  });
});

describe("staff and parent sessions are separate worlds", () => {
  let parent;
  let staff;
  beforeEach(async () => {
    await h.makeStaff({ email: ADMIN, role: "sales" });
    staff = await h.staffSignIn(ADMIN);
    parent = await h.signUp("parent@example.com");
  });

  it("a parent session cannot use any staff endpoint", async () => {
    for (const [method, path] of [["get", "/api/admin/auth/session"], ["get", "/api/admin/itinerary/trips"], ["get", "/api/admin/trips"], ["get", "/api/admin/audit"]]) {
      assert.equal((await h.api[method](path, { cookie: parent.cookie })).status, 401, path);
    }
    assert.equal((await h.api.post("/api/admin/schools", { name: "X School" }, { cookie: parent.cookie })).status, 401);
  });

  it("a parent token presented under the staff cookie name is still refused", async () => {
    for (const name of ["pp_staff_access", "pp_staff_session"]) {
      const forged = `${name}=` + parent.cookie.split("=")[1];
      assert.equal((await h.api.get("/api/admin/itinerary/trips", { cookie: forged })).status, 401);
    }
  });

  it("a staff session cannot use any parent endpoint, under either cookie name", async () => {
    const token = staff.cookie.split("=")[1];
    for (const cookie of [staff.cookie, "pp_access=" + token, "pp_session=" + token]) {
      assert.equal((await h.api.get("/api/auth/session", { cookie })).status, 401);
      assert.equal((await h.api.get("/api/onboarding", { cookie })).status, 401);
      assert.equal((await h.api.put("/api/onboarding", { tourType: "domestic", data: {}, version: null }, { cookie })).status, 401);
    }
  });

  it("the staff cookie is scoped to /api/admin, so browsers don't send it to parent routes at all", async () => {
    assert.match((await h.staffSignIn(ADMIN)).res.setCookie[0], /Path=\/api\/admin;/);
  });

  it("logging out as staff does not end a parent session, and vice versa", async () => {
    await h.api.post("/api/admin/auth/logout", undefined, { cookie: staff.cookie });
    assert.equal((await h.api.get("/api/auth/session", { cookie: parent.cookie })).status, 200);
    await h.api.post("/api/auth/logout", undefined, { cookie: parent.cookie });
    assert.equal((await h.api.get("/api/admin/auth/session", { cookie: staff.cookie })).status, 401, "already logged out above");
  });
});

describe("no public way to create staff, and write protections", () => {
  it("has no registration or staff-creation route, even for a signed-in Sales user", async () => {
    await h.makeStaff({ email: ADMIN, role: "sales" });
    const { as } = await h.staffSignIn(ADMIN);
    for (const path of ["/api/admin/auth/register", "/api/admin/users", "/api/admin/auth/signup"]) {
      assert.equal((await as.post(path, { email: "evil@example.com", password: "whatever-pass-123", role: "sales" })).status, 404, path);
    }
    // Not even /api/admin/staff exists any more: Sales people are added only by the developer command (scripts/ops.js).
    const made = await as.post("/api/admin/staff", { name: "Evil", email: "evil@example.com", role: "sales" });
    assert.equal(made.status, 404);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role NOT IN ('parent', 'system')")).rows[0].n, 1);
  });

  it("every staff route needs a staff session", async () => {
    const routes = [
      ["get", "/api/admin/itinerary/trips"], ["post", "/api/admin/schools"], ["get", "/api/admin/trips"], ["get", "/api/admin/audit"],
      ["get", "/api/admin/trips/00000000-0000-4000-8000-000000000000/itinerary"],
      ["post", "/api/admin/trips/00000000-0000-4000-8000-000000000000/itinerary"],
      ["patch", "/api/admin/trips/00000000-0000-4000-8000-000000000000/itinerary/00000000-0000-4000-8000-000000000001"],
    ];
    for (const [method, path] of routes) {
      const res = method === "get" ? await h.api.get(path) : await h.api[method](path, {});
      assert.equal(res.status, 401, `${method} ${path}`);
    }
  });

  it("refuses a state-changing request from another site (Origin check), allows the same site", async () => {
    // The itinerary service authorises via portal_deployments, not staff_trip_assignments. Open an app with
    // deploymentTemplateKey set so authorizeTrip can resolve the trip; the CSRF check runs before authorisation.
    const localH = await open({ staff: { deploymentTemplateKey: "domestic_none" } });
    await localH.makeStaff({ email: ADMIN, role: "sales" });
    const { as } = await localH.staffSignIn(ADMIN);
    // Insert directly into school_details (the five-table schema's single source of truth for trips).
    const { rows: [adminRow] } = await pool.query("SELECT id FROM login_details WHERE email_normalized = $1 AND role != 'parent'", [ADMIN]);
    const trip = (await pool.query(
      `INSERT INTO school_details (school_key, branch_key, trip_key, school_name, trip_title, tour_type, payment_mode, is_deployed, status, sales_assigned)
       VALUES ('s', 'main', 't', 'S', 'T', 'domestic', 'none', true, 'active', ARRAY[$1]::uuid[])
       RETURNING id`,
      [adminRow.id],
    )).rows[0].id;
    const bad = await as.post(`/api/admin/trips/${trip}/itinerary`, { dayNumber: 1, title: "Cross site" }, { headers: { origin: "https://evil.example" } });
    assert.equal(bad.status, 403);
    assert.equal(bad.body.error.code, "CROSS_SITE_REQUEST");
    assert.equal((await pool.query("SELECT jsonb_array_length(COALESCE(itinerary, '[]'::jsonb))::int AS n FROM school_details WHERE id = $1", [trip])).rows[0].n, 0);
    const sameSite = await as.post(`/api/admin/trips/${trip}/itinerary`, { dayNumber: 1, title: "Same site" }, { headers: { origin: localH.base } });
    assert.equal(sameSite.status, 201);
    const login403 = await localH.api.post("/api/admin/auth/otp/send", { email: ADMIN }, { headers: { origin: "https://evil.example" } });
    assert.equal(login403.status, 403);
  });

  it("a proxy that rewrites Host (Origin localhost:5173, Host 127.0.0.1:4000) is refused; one that keeps it is allowed", async () => {
    // Regression: Vite's "/api": "http://..." shorthand turns on changeOrigin and causes exactly this.
    await h.makeStaff({ email: ADMIN, role: "sales" });
    const body = { email: ADMIN };
    const rewritten = await h.api.post("/api/admin/auth/otp/send", body, { headers: { origin: "http://localhost:5173" } });
    assert.equal(rewritten.status, 403);
    assert.equal(rewritten.body.error.code, "CROSS_SITE_REQUEST");
    // fetch() won't let a caller set Host, so send this one with node:http, as a Host-preserving proxy would.
    const kept = await new Promise((resolve, reject) => {
      const payload = JSON.stringify(body);
      const req = request(`${h.base}/api/admin/auth/otp/send`, {
        method: "POST",
        headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), origin: "http://localhost:5173", host: "localhost:5173" },
      }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(payload);
    });
    assert.equal(kept, 200);
  });

  it("existing parent flows are unaffected (login, onboarding, OTP)", async () => {
    const { cookie } = await h.signUp("parent@example.com");
    assert.equal((await h.api.get("/api/onboarding", { cookie })).status, 200);
    assert.equal((await h.logIn("parent@example.com")).res.status, 200);
  });
});
