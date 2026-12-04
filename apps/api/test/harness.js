import assert from "node:assert/strict";
import { createApp } from "../src/app.js";
import { createStaff } from "../src/modules/staff/provision.js";
import { startAdminFixture } from "./support/fixture-admin.js";
import { answerFields, getDefinition } from "../src/modules/onboarding/definitions.js";
import { ACK, captureSender, counterCodes, fakeClock, registrationFields, testAuthConfig, testOtpConfig, testStaffConfig } from "./helpers.js";

const SEC = 1000;

/** The real app on a random local port, with a capturing sender and a controllable OTP clock. */
export async function startApp({ db, auth = {}, staff = {}, portalSecrets, passwordHashing, renderPdf, pdfRendering, drive, pdfStorage, trustProxyHops, frontendDist, payments, paymentProviderOverride }) {
  const clock = fakeClock();
  const sender = captureSender();
  const logged = [];
  const warned = [];
  const { app, services } = createApp({
    db,
    sender,
    // `drive` is a fake Google Drive (test/fake-drive.js): the app then stores PDFs in it, over real HTTP to it.
    config: {
      trustProxyHops,
      portalSecrets,
      payments, // { provider: "mock", amounts: { domestic_payment: paise } } switches the simulated payment on
      otp: testOtpConfig(), auth: testAuthConfig(auth), staff: testStaffConfig(staff), passwordHashing, pdfRendering,
      pdfStorage: pdfStorage ?? (drive ? { mode: "google-drive", drive: { clientId: drive.options.clientId, clientSecret: drive.options.clientSecret, refreshToken: drive.options.refreshToken, account: drive.options.account }, missing: [], rootName: "Young Edsplorer" } : undefined),
    },
    driveEndpoints: drive ? { apiBase: drive.options.apiBase, uploadBase: drive.options.uploadBase, tokenUrl: drive.options.tokenUrl, timeoutMs: 1500 } : undefined,
    clock,
    frontendDist, // optional: a built portal to serve (layout checks drive a real browser against it)
    paymentProviderOverride, // optional: a test payment provider (e.g. one that fails)
    generateCode: counterCodes(),
    logger: { error: (m) => logged.push(m), warn: (m) => warned.push(m) },
    renderPdf,
  });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;

  const makeClient = (origin) => {
    const call = async (method, path, { body, cookie, raw, headers = {} } = {}) => {
      const res = await fetch(origin + path, {
        method,
        headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
        body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      });
      // `raw` is the body's bytes (for files such as the registration PDF); `body` is the parsed JSON, when it is JSON.
      const bytes = Buffer.from(await res.arrayBuffer());
      let parsed = null;
      try {
        parsed = JSON.parse(bytes.toString("utf8"));
      } catch {
        /* no body, or not JSON */
      }
      return { status: res.status, headers: res.headers, body: parsed, raw: bytes, setCookie: res.headers.getSetCookie?.() ?? [] };
    };
    return {
      get: (p, o) => call("GET", p, o),
      post: (p, body, o) => call("POST", p, { ...o, body }),
      put: (p, body, o) => call("PUT", p, { ...o, body }),
      patch: (p, body, o) => call("PATCH", p, { ...o, body }),
      del: (p, o) => call("DELETE", p, o),
      delete: (p, _body, o) => call("DELETE", p, o), // same shape as post/put, for route tables
    };
  };
  const api = makeClient(base);
  // The old admin-shaped routes live ONLY on this private test server (see test/support/fixture-admin.js): the product has none.
  const fixture = await startAdminFixture({ services, db });
  const fixtureApi = makeClient(fixture.base);

  /** Real OTP flow over HTTP -> single-use verification token. */
  async function verifiedToken(email, purpose) {
    clock.advance(31 * SEC);
    const sent = await api.post("/api/email-otp/send", { email, purpose });
    assert.equal(sent.status, 200);
    const res = await api.post("/api/email-otp/verify", { email, purpose, code: sender.last().code });
    assert.equal(res.status, 200);
    return res.body.verificationToken;
  }
  // The ACCESS cookie ("pp_access=...") is what protected requests carry; the refresh cookie only goes to /api/auth.
  const cookieOf = (res) => (res.setCookie.find((c) => c.startsWith("pp_access=") && !c.startsWith("pp_access=;")) ?? "").split(";")[0];
  const refreshCookieOf = (res) => (res.setCookie.find((c) => c.startsWith("pp_refresh=") && !c.startsWith("pp_refresh=;")) ?? "").split(";")[0];

  /** Registers a new account and returns its access cookie ("pp_access=...") and refresh cookie. */
  async function signUp(email, { role = "Student", ...over } = {}) {
    const verificationToken = await verifiedToken(email, "registration");
    const res = await api.post("/api/registrations", { ...registrationFields(email, { role, ...over }), verificationToken });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return { cookie: cookieOf(res), refreshCookie: refreshCookieOf(res), registrationId: res.body.registrationId, res };
  }
  /** Logs in with a fresh login OTP. */
  async function logIn(email) {
    const verificationToken = await verifiedToken(email, "login");
    const res = await api.post("/api/auth/login", { email, verificationToken });
    return { res, cookie: cookieOf(res), refreshCookie: refreshCookieOf(res) };
  }

  /** Creates a Sales account the way the provisioning script does (no HTTP route exists for this). Sales have no password. */
  async function makeStaff({ email = "sales@example.com", role = "sales", name = "Sam Sales" } = {}) {
    await createStaff(db, { email, name, role });
    return { email };
  }
  const staffCookieOf = (res) => (res.setCookie.find((c) => c.startsWith("pp_staff_access=") && !c.startsWith("pp_staff_access=;")) ?? "").split(";")[0];
  const staffRefreshCookieOf = (res) => (res.setCookie.find((c) => c.startsWith("pp_staff_refresh=") && !c.startsWith("pp_staff_refresh=;")) ?? "").split(";")[0];
  /**
   * Signs a Sales member in over HTTP with the emailed code (the only way in) and returns their cookie plus a small
   * authenticated client. For an email with no Sales account no code is sent, so the response is the failed sign-in.
   */
  async function staffSignIn(email, _ignored, opts) {
    // Mail to a Sales account is sent in the background: wait for it. An address that is not an active Sales account gets none.
    const mailAfter = async (before) => {
      for (let i = 0; i < 25 && sender.sent.length === before; i++) await new Promise((r) => setTimeout(r, 10));
      return sender.sent.length > before;
    };
    clock.advance(31 * SEC);
    const before = sender.sent.length;
    let asked = await api.post("/api/admin/auth/otp/send", { email }, opts);
    // Two apps on one database each have their own fake clock: wait out a cooldown set by the other one's clock.
    for (let i = 0; i < 3 && asked.status === 429 && asked.body?.error?.retryAfterSeconds; i++) {
      clock.advance((asked.body.error.retryAfterSeconds + 1) * SEC);
      asked = await api.post("/api/admin/auth/otp/send", { email }, opts);
    }
    let mailed = asked.status === 200 && (await mailAfter(before));
    if (asked.status === 200 && !mailed && asked.body?.alreadySent) {
      // A code was already pending (never delivered, or expired): ask for a new one.
      clock.advance(31 * SEC);
      const again = await api.post("/api/admin/auth/otp/resend", { email }, opts);
      mailed = again.status === 200 && (await mailAfter(before));
    }
    const code = mailed ? sender.last().code : "000000";
    const res = await api.post("/api/admin/auth/otp/login", { email, code }, opts);
    const cookie = staffCookieOf(res);
    const as = {
      get: (p, o) => api.get(p, { cookie, ...o }),
      post: (p, b, o) => api.post(p, b, { cookie, ...o }),
      patch: (p, b, o) => api.patch(p, b, { cookie, ...o }),
      put: (p, b, o) => api.put(p, b, { cookie, ...o }),
      del: (p, o) => api.del(p, { cookie, ...o }),
    };
    return { res, cookie, refreshCookie: staffRefreshCookieOf(res), as };
  }
  /** Adds a Sales email to the allowlist, as the developer command `sales:allow` does. */
  const allowSales = (email, name = "Sam Sales") => services.staffManagement.createSales({ id: null, email: "cli:test" }, { email, name });
  /** makeStaff + staffSignIn in one step. */
  async function staffUser(over = {}) {
    // role "admin" is the DEVELOPER acting through the test-only fixture server: there is no admin account or login any more.
    if (over.role === "admin") {
      const as = {
        get: (p, o) => fixtureApi.get(p, o),
        post: (p, b, o) => fixtureApi.post(p, b, o),
        patch: (p, b, o) => fixtureApi.patch(p, b, o),
        put: (p, b, o) => fixtureApi.put(p, b, o),
        del: (p, o) => fixtureApi.del(p, o),
      };
      return { res: { status: 200, body: { staff: { email: "admin@example.com", role: "admin" } } }, cookie: "pp_staff_access=fixture", refreshCookie: "", as, fixture: true };
    }
    const made = await makeStaff(over);
    return staffSignIn(made.email);
  }

  return {
    makeStaff, allowSales, staffSignIn, staffUser, staffCookieOf, staffRefreshCookieOf,
    api, base, clock, sender, logged, warned, services, verifiedToken, signUp, logIn, cookieOf, refreshCookieOf,
    fixture,
    close: async () => {
      await fixture.close();
      await new Promise((r) => server.close(r));
    },
  };
}

const SAMPLE = {
  age: "10",
  dateOfBirth: "2012-05-04",
  passportIssueDate: "2020-01-10",
  passportExpiryDate: "2030-01-09",
  panHolderDob: "1985-03-02",
  phone: "9876543210",
  passportNumber: "AW246971",
  panNumber: "ACGPA3164K",
};

/** A complete, valid set of answers for a tour and role, built from the definition itself. */
export function validAnswers(tourType, role) {
  const def = getDefinition(tourType, role);
  const out = {};
  for (const field of answerFields(def)) {
    if (SAMPLE[field.key]) out[field.key] = SAMPLE[field.key];
    else if (field.type === "select") out[field.key] = field.options[0];
    else out[field.key] = `Sample ${field.key}`.slice(0, field.max);
  }
  return out;
}

/**
 * Fills in and submits a parent's form for one enrolment through the real API (the form must be submitted before a parent can
 * see any trip document or itinerary). `who` is { cookie, enrolmentId }. Returns the submit response.
 */
export async function submitEnrolment(h, who, { tourType = "domestic", role = "student" } = {}) {
  const base = validAnswers(tourType, role);
  const data = { ...base, ...Object.fromEntries(Object.entries({ fullName: "Asha Rao", dateOfBirth: "2016-05-04", phone: "9876543210" }).filter(([k]) => k in base)) };
  const saved = await h.api.put("/api/onboarding", { tourType, data, currentSection: null, version: null, enrolmentId: who.enrolmentId }, { cookie: who.cookie });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const res = await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId: who.enrolmentId, ...ACK }, { cookie: who.cookie });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res;
}
