import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, validAnswers } from "./harness.js";
import { ACK, createTestPool, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";

// Compatibility with a database that does NOT have migration 036 yet (the new payment columns on onboarding_details).
// With online payment switched off (the production default), nothing may read or write a payment column: draft saving, autosave,
// the payment routes and a plain submission must all work exactly as before, whether or not 036 has been applied. These tests
// pass on a database with 036 and on one without it; the suite is run against both.
const pool = createTestPool();
const KEYS = { domestic_none: "key-dn", domestic_payment: "key-dp", international_none: "key-in", international_payment: "key-ip" };
const NEW_COLUMNS = /payment_(txnid|receipt|amount|currency|provider|status|processing|verified|failure|submission|started|updated|attempts|history)/;
const has036 = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'onboarding_details' AND column_name = 'payment_status'")).rowCount > 0;

/** A pool that records every SQL text sent through it (directly or through a transaction's client). */
function spyOn(real, log) {
  const record = (sql) => log.push(String(sql?.text ?? sql));
  const wrapClient = (c) => new Proxy(c, {
    get(t, k) {
      if (k === "query") return (sql, ...a) => { record(sql); return t.query(sql, ...a); };
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
  return new Proxy(real, {
    get(t, k) {
      if (k === "query") return (sql, ...a) => { record(sql); return t.query(sql, ...a); };
      if (k === "connect") return async (...a) => wrapClient(await t.connect(...a));
      const v = t[k];
      return typeof v === "function" ? v.bind(t) : v;
    },
  });
}

let h;
let log;
let admin;
let school;
let n = 0;
async function start(over = {}) {
  log = [];
  h = await startApp({ db: spyOn(pool, log), portalSecrets: KEYS, staff: { requireBinding: true }, ...over });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  school = (await admin.as.post("/api/admin/schools", { name: "Greenfield Public School" })).body.school;
}
beforeEach(() => resetTables(pool));
afterEach(() => h.close());
after(() => pool.end());

async function trip(paymentMode) {
  const t = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: `domestic ${paymentMode} ${++n}`, tourType: "domestic", paymentMode, destination: "Manali", academicYear: "2027-28" })).body.trip;
  await admin.as.post(`/api/admin/trips/${t.id}/status`, { status: "active" });
  await admin.as.post(`/api/admin/trips/${t.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, t.id, { isDeployed: true });
  return t;
}
async function parent(t) {
  const email = `p${++n}@example.com`;
  const reg = await h.api.post("/api/registrations", { firstName: "Asha", lastName: "Rao", role: "Student", phone: "9876543210", email, password: "correct-horse-battery", verificationToken: await h.verifiedToken(email, "registration"), publicTrip: slugsOf(t) }, { headers: { "x-portal-key": KEYS[t.templateKey] } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const cookie = h.cookieOf(reg);
  const enrolmentId = (await h.api.get("/api/enrolments", { cookie })).body.enrolments[0].id;
  const created = await h.api.put("/api/onboarding", { tourType: "domestic", data: {}, currentSection: null, version: null, enrolmentId }, { cookie });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return { cookie, enrolmentId, version: created.body.form.version, t };
}
const touchedPaymentColumns = () => log.filter((sql) => NEW_COLUMNS.test(sql));

describe("online payment OFF (the production default): nothing reads a payment column", () => {
  beforeEach(() => start());

  it("draft saves and repeated autosaves work, on a paid trip and a non-paid one, and no query names a payment column", async () => {
    for (const mode of ["payment", "none"]) {
      const p = await parent(await trip(mode));
      const data = validAnswers("domestic", "student");
      let version = p.version;
      const keys = Object.keys(data);
      for (let i = 1; i <= 4; i += 1) { // autosave: the same page saving again and again as the parent types
        const partial = Object.fromEntries(keys.slice(0, i * 2).map((k) => [k, data[k]]));
        const res = await h.api.put("/api/onboarding", { tourType: "domestic", data: partial, currentSection: "review", version, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
        assert.equal(res.status, 200, `${mode} save ${i}: ${JSON.stringify(res.body)}`);
        version = res.body.form.version;
      }
      const state = await h.api.get(`/api/onboarding?enrolment=${p.enrolmentId}`, { cookie: p.cookie });
      assert.equal(state.status, 200);
      assert.equal(state.body.trip.payment.status, mode === "payment" ? "not_configured" : "not_required");
    }
    assert.deepEqual(touchedPaymentColumns(), []);
  });

  it("the payment routes answer PAYMENT_UNAVAILABLE without any database read of payment data", async () => {
    const p = await parent(await trip("payment"));
    const before = log.length;
    for (const [method, path] of [["get", "/api/payment/YEM0123456789ABCDEF01/status"], ["get", "/api/receipt/YEM0123456789ABCDEF01"]]) {
      const res = await h.api[method](path, { cookie: p.cookie });
      assert.equal(res.status, 503, path);
      assert.equal(res.body.error.code, "PAYMENT_UNAVAILABLE", path);
    }
    const init = await h.api.post("/api/payment/initiate", { enrolmentId: p.enrolmentId, version: p.version, ...ACK }, { cookie: p.cookie, headers: { "x-portal-key": KEYS.domestic_payment } });
    assert.equal(init.status, 503);
    assert.equal(init.body.error.code, "PAYMENT_UNAVAILABLE");
    assert.deepEqual(log.slice(before).filter((sql) => NEW_COLUMNS.test(sql)), []);
    assert.deepEqual(touchedPaymentColumns(), []);
  });

  it("a paid trip is submitted by the plain route exactly as before, and a bad transaction id is still a 400 for a signed-in parent", async () => {
    const p = await parent(await trip("payment"));
    const data = validAnswers("domestic", "student");
    const saved = await h.api.put("/api/onboarding", { tourType: "domestic", data, currentSection: "review", version: p.version, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
    const submit = await h.api.post("/api/onboarding/submit", { version: saved.body.form.version, enrolmentId: p.enrolmentId, ...ACK }, { cookie: p.cookie });
    assert.equal(submit.status, 200, JSON.stringify(submit.body));
    assert.equal((await h.api.get("/api/receipt/not-valid!", { cookie: p.cookie })).status, 400);
    assert.deepEqual(touchedPaymentColumns(), []);
  });
});

describe("after migration 036, with online payment ON, saving still works and is only held back by a live pending payment", { skip: !has036 && "needs migration 036" }, () => {
  beforeEach(() => start({ payments: { provider: "mock", amounts: { domestic_payment: 100000 } } }));

  it("normal saves work when nothing is pending, and the check reads the payment column only now", async () => {
    const p = await parent(await trip("payment"));
    const data = validAnswers("domestic", "student");
    const res = await h.api.put("/api/onboarding", { tourType: "domestic", data, currentSection: "review", version: p.version, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(touchedPaymentColumns().length > 0, "with payment on the pending check runs");
  });
});
