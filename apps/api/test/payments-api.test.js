import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp, validAnswers } from "./harness.js";
import { ACK, createTestPool, resetTables, slugsOf, syncSchoolDetails } from "./helpers.js";
import { createMockProvider } from "../src/modules/payments/providers/mock.js";
import { assertProvider } from "../src/modules/payments/providers/contract.js";
import { minorToRupees, rupeesToMinor } from "../src/modules/payments/amounts.js";
import { loadConfig } from "../src/config.js";
import { readPdf } from "./pdf-text.js";

// The simulated payment: a paid parent pays (no money is collected), the registration is submitted ONLY after the payment is
// verified on the server, and a receipt is issued. Everything runs against the local disposable test database.
const pool = createTestPool();
// These tests need the payment columns of migration 036. On a database without it, test/payments-compat.test.js is the check.
const has036 = (await pool.query("SELECT 1 FROM information_schema.columns WHERE table_name = 'onboarding_details' AND column_name = 'payment_status'")).rowCount > 0;
const suite = has036 ? describe : describe.skip;
const KEYS = { domestic_none: "key-dn", domestic_payment: "key-dp", international_none: "key-in", international_payment: "key-ip" };
const AMOUNTS = { domestic_payment: 1298000, international_payment: 4550050 }; // paise: two different mock prices
const PAYMENTS = { provider: "mock", amounts: AMOUNTS };
let h;
let admin;
let school;
let outcome; // what the test provider answers: "success" or a failure code
let n = 0;

async function start(over = {}) {
  outcome = "success";
  h = await startApp({
    db: pool, portalSecrets: KEYS, payments: PAYMENTS, staff: { requireBinding: true },
    paymentProviderOverride: createMockProvider({ outcome: () => outcome }),
    ...over,
  });
  admin = await h.staffUser({ email: "admin@example.com", role: "admin" });
  school = (await admin.as.post("/api/admin/schools", { name: "Greenfield Public School" })).body.school;
}
beforeEach(async () => {
  await resetTables(pool);
  await start();
});
afterEach(() => h.close());
after(() => pool.end());

async function paidTrip(tourType = "domestic", paymentMode = "payment") {
  const trip = (await admin.as.post(`/api/admin/schools/${school.id}/trips`, { title: `${tourType} ${paymentMode} ${++n}`, tourType, paymentMode, destination: "Manali", academicYear: "2027-28" })).body.trip;
  await admin.as.post(`/api/admin/trips/${trip.id}/status`, { status: "active" });
  await admin.as.post(`/api/admin/trips/${trip.id}/public-registration`, { enabled: true });
  await syncSchoolDetails(pool, trip.id, { isDeployed: true });
  return trip;
}
/** A parent registered on the trip, with the form ready to submit. Returns what the payment calls need. */
async function parent(trip, email = `p${++n}@example.com`, role = "Student") {
  const verificationToken = await h.verifiedToken(email, "registration");
  const reg = await h.api.post("/api/registrations", { firstName: "Asha", lastName: "Rao", role, phone: "9876543210", email, password: "correct-horse-battery", verificationToken, publicTrip: slugsOf(trip) }, { headers: { "x-portal-key": KEYS[trip.templateKey] } });
  assert.equal(reg.status, 201, JSON.stringify(reg.body));
  const cookie = h.cookieOf(reg);
  const enrolmentId = (await h.api.get("/api/enrolments", { cookie })).body.enrolments[0].id;
  const created = await h.api.put("/api/onboarding", { tourType: trip.tourType, data: {}, currentSection: null, version: null, enrolmentId }, { cookie });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const data = validAnswers(trip.tourType, role.toLowerCase());
  const saved = await h.api.put("/api/onboarding", { tourType: trip.tourType, data, currentSection: "review", version: created.body.form.version, enrolmentId }, { cookie });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  return { cookie, enrolmentId, version: saved.body.form.version, data, email, trip };
}
const portalOf = (trip) => ({ "x-portal-key": KEYS[trip.templateKey] });
const payBody = (p, over = {}) => ({ enrolmentId: p.enrolmentId, version: p.version, data: p.data, ...ACK, ...over });
const pay = (p, over, opts = {}) => h.api.post("/api/payment/initiate", payBody(p, over), { cookie: p.cookie, headers: portalOf(p.trip), ...opts });
const formStatus = async (p) => (await pool.query("SELECT status FROM onboarding_details WHERE id = $1", [p.enrolmentId])).rows[0].status;
// The payments recorded on registrations (one current attempt per registration; earlier failures are in `history`).
const txnRows = async () => (await pool.query(
  `SELECT id AS onboarding_id, payment_txnid AS txnid, payment_receipt_id AS receipt_id, payment_status AS status, payment_receipt_data AS receipt_data,
          payment_amount_minor AS amount_minor, payment_attempts AS attempts, payment_history AS history, payment_failure_code AS failure_code,
          payment_provider AS provider, payment_processing_mode AS processing_mode
     FROM onboarding_details WHERE payment_status IS NOT NULL ORDER BY payment_started_at`)).rows;
/** Writes a payment attempt straight into the database (as a bug or a person with database access might), to test the database's own rules. */
let rawN = 0;
const rawStart = (id, { provider = "mock", mode = "SIMULATED", txnid = `ZZ${String(++rawN).padStart(10, "0")}` } = {}) => pool.query(
  `UPDATE onboarding_details SET payment_txnid = $2, payment_amount_minor = 100, payment_currency = 'INR', payment_provider = $3,
          payment_processing_mode = $4, payment_status = 'PENDING', payment_submission = '{}'::jsonb, payment_started_at = now(),
          payment_updated_at = now(), payment_attempts = payment_attempts + 1 WHERE id = $1`, [id, txnid, provider, mode]);
const rawSet = (id, set, params = []) => pool.query(`UPDATE onboarding_details SET ${set} WHERE id = $1`, [id, ...params]);

suite("a paid parent pays (simulated) and the registration is submitted only after the payment is verified", () => {
  it("domestic paid: pays, registration is submitted and locked, a simulated receipt is issued with the server's amount", async () => {
    const p = await parent(await paidTrip("domestic"));
    const res = await pay(p);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    const t = res.body.payment;
    assert.equal(t.status, "MOCK_SUCCESS");
    assert.notEqual(t.status, "SUCCESS");
    assert.equal(t.simulated, true);
    assert.equal(t.paymentMode, "SIMULATED");
    assert.equal(t.amountMinor, AMOUNTS.domestic_payment);
    assert.equal(t.currency, "INR");
    assert.equal(t.registrationSubmitted, true);
    assert.match(t.txnid, /^YEM[A-F0-9]{18}$/);
    assert.equal(await formStatus(p), "submitted");
    // locked: the form can no longer be changed
    const edit = await h.api.put("/api/onboarding", { tourType: "domestic", data: p.data, currentSection: "review", version: p.version + 5, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
    assert.equal(edit.status, 409);
    const rc = await h.api.get(`/api/receipt/${t.txnid}`, { cookie: p.cookie });
    assert.equal(rc.status, 200);
    const r = rc.body.receipt;
    assert.equal(r.txnid, t.txnid);
    assert.match(r.receiptId, /^YER[A-F0-9]{14}$/);
    assert.equal(r.status, "MOCK_SUCCESS");
    assert.equal(r.simulated, true);
    assert.equal(r.notice, "SIMULATED PAYMENT – NO MONEY COLLECTED");
    assert.equal(r.amountMinor, 1298000);
    assert.equal(r.amount, "12980.00");
    assert.equal(r.currency, "INR");
    assert.equal(r.customerName, "Asha Rao");
    assert.equal(r.customerEmail, p.email);
    assert.equal(r.tripTitle, p.trip.title);
    assert.ok(!Number.isNaN(Date.parse(r.paidAt)));
    const st = await h.api.get(`/api/payment/${t.txnid}/status`, { cookie: p.cookie });
    assert.equal(st.body.payment.status, "MOCK_SUCCESS");
  });

  it("international paid uses its own, different, configured amount", async () => {
    const p = await parent(await paidTrip("international"));
    const res = await pay(p);
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.equal(res.body.payment.amountMinor, AMOUNTS.international_payment);
    const r = (await h.api.get(`/api/receipt/${res.body.payment.txnid}`, { cookie: p.cookie })).body.receipt;
    assert.equal(r.amount, "45500.50");
    assert.equal(await formStatus(p), "submitted");
  });

  for (const kind of ["domestic", "international"]) {
    it(`${kind} paid: the receipt downloads as a real PDF with the receipt's details, a clean filename and a quiet simulated disclosure`, async () => {
      const p = await parent(await paidTrip(kind));
      const t = (await pay(p)).body.payment;
      const before = await txnRows();
      const json = (await h.api.get(`/api/receipt/${t.txnid}`, { cookie: p.cookie })).body.receipt;
      const res = await h.api.get(`/api/receipt/${t.txnid}/pdf`, { cookie: p.cookie });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("content-type"), /^application\/pdf\b/);
      assert.equal(res.headers.get("content-disposition"), `attachment; filename="YED-Payment-Receipt-${json.receiptId}.pdf"`);
      assert.equal(res.headers.get("x-content-type-options"), "nosniff");
      assert.equal(res.headers.get("cache-control"), "no-store");
      assert.equal(res.raw.subarray(0, 5).toString(), "%PDF-");
      const pdf = await readPdf(res.raw);
      assert.equal(pdf.numPages, 1);
      assert.ok(!pdf.jsActions, "no scripts inside the PDF");
      assert.equal(pdf.annotations, 0, "no links or actions inside the PDF");
      const money = new Intl.NumberFormat("en-IN", { minimumFractionDigits: 2 }).format(json.amountMinor / 100);
      for (const text of ["Payment receipt", json.receiptId, json.txnid, json.serviceName, json.tripTitle, json.school, json.registrationReference,
        json.customerName, json.customerEmail, `₹${money}`, "Successful", "Payment mode: Simulated · No money was collected", "IST"]) {
        assert.ok(pdf.text.includes(text), `the PDF should contain "${text}"; got: ${pdf.text}`);
      }
      assert.ok(!/test receipt|not proof|MOCK_SUCCESS|SIMULATED PAYMENT/i.test(pdf.text), "no repeated test wording");
      assert.deepEqual(await txnRows(), before, "downloading changes no payment record");
      assert.equal(await formStatus(p), "submitted");
    });
  }

  it("the receipt PDF is only for the owner's own successful payment, with a session", async () => {
    const trip = await paidTrip("domestic");
    const a = await parent(trip);
    const b = await parent(trip);
    const t = (await pay(a)).body.payment;
    assert.equal((await h.api.get(`/api/receipt/${t.txnid}/pdf`)).status, 401);
    assert.equal((await h.api.get(`/api/receipt/${t.txnid}/pdf`, { cookie: b.cookie })).status, 404, "another parent's receipt is a plain not-found");
    assert.equal((await h.api.get(`/api/receipt/NOSUCHTXN1234/pdf`, { cookie: a.cookie })).status, 404);
    assert.equal((await h.api.get(`/api/receipt/bad!/pdf`, { cookie: a.cookie })).status, 400);
    assert.equal((await h.api.get(`/api/receipt/${t.txnid}/pdf`, { cookie: a.cookie })).status, 200);
  });

  it("the database refuses a plain SUCCESS for a mock payment, a MOCK_SUCCESS for a real provider, and a payment that skips PENDING", async () => {
    const trip = await paidTrip("domestic");
    const a = await parent(trip);
    const receipt = "payment_receipt_id = 'YERTEST00000001', payment_receipt_data = '{}'::jsonb, payment_verified_at = now()";
    // a payment cannot appear already finished
    await assert.rejects(rawSet(a.enrolmentId, `payment_status = 'SUCCESS'`), /must start as PENDING/);
    await rawStart(a.enrolmentId, { provider: "mock", mode: "SIMULATED" });
    await assert.rejects(rawSet(a.enrolmentId, `payment_status = 'SUCCESS', ${receipt}`), /onboarding_payment_mock_chk/);
    const b = await parent(trip);
    await rawStart(b.enrolmentId, { provider: "payu", mode: "LIVE" });
    await assert.rejects(rawSet(b.enrolmentId, `payment_status = 'MOCK_SUCCESS', ${receipt}`), /onboarding_payment_mock_chk/);
    // a real provider cannot be "simulated", and a mock cannot be "live"
    const c = await parent(trip);
    await assert.rejects(rawStart(c.enrolmentId, { provider: "mock", mode: "LIVE" }), /onboarding_payment_mock_chk/);
    await assert.rejects(rawStart(c.enrolmentId, { provider: "payu", mode: "SIMULATED" }), /onboarding_payment_mock_chk/);
  });

  it("a success is only recorded together with a submitted registration, a receipt and a verification time", async () => {
    const p = await parent(await paidTrip("domestic"));
    await rawStart(p.enrolmentId);
    // paid but still a draft: refused
    await assert.rejects(rawSet(p.enrolmentId, `payment_status = 'MOCK_SUCCESS', payment_receipt_id = 'YERTEST00000002', payment_receipt_data = '{}'::jsonb, payment_verified_at = now()`), /onboarding_payment_submitted_chk/);
    // a success without a receipt: refused
    await assert.rejects(rawSet(p.enrolmentId, `payment_status = 'MOCK_SUCCESS'`), /onboarding_payment_success_chk|onboarding_payment_submitted_chk/);
    // the amount must be positive, the currency INR, the transaction id well formed
    await assert.rejects(pool.query("UPDATE onboarding_details SET payment_amount_minor = 0 WHERE id = $1", [p.enrolmentId]), /cannot change|onboarding_payment_amount_chk/);
    assert.equal(await formStatus(p), "draft");
  });

  it("the provider contract: the mock provider is SIMULATED and its only success word is MOCK_SUCCESS", () => {
    const m = createMockProvider();
    assert.equal(m.successStatus, "MOCK_SUCCESS");
    assert.equal(m.paymentMode, "SIMULATED");
    assert.throws(() => assertProvider({ ...m, successStatus: "SUCCESS" }), /SIMULATED \/ MOCK_SUCCESS/);
    assert.throws(() => assertProvider({ name: "payu", paymentMode: "LIVE", successStatus: "SUCCESS" }), /missing/);
  });
});

suite("who may pay, and for what", () => {
  it("is refused without a session", async () => {
    const p = await parent(await paidTrip("domestic"));
    const res = await h.api.post("/api/payment/initiate", payBody(p), { headers: portalOf(p.trip) });
    assert.equal(res.status, 401);
    assert.equal((await h.api.get("/api/receipt/YEMAAAAAAAAAAAAAAAAAA")).status, 401);
    assert.equal(await formStatus(p), "draft");
  });

  it("a non-paid trip cannot start a payment", async () => {
    const p = await parent(await paidTrip("domestic", "none"));
    const res = await pay(p);
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "PAYMENT_NOT_REQUIRED");
    assert.equal((await txnRows()).length, 0);
    assert.equal(await formStatus(p), "draft");
  });

  it("another parent's registration is a plain not-found, and nothing is created", async () => {
    const trip = await paidTrip("domestic");
    const mine = await parent(trip);
    const other = await parent(trip);
    const res = await h.api.post("/api/payment/initiate", payBody(mine), { cookie: other.cookie, headers: portalOf(trip) });
    assert.equal(res.status, 404);
    assert.equal(res.body.error.code, "REGISTRATION_NOT_FOUND");
    assert.equal((await txnRows()).length, 0);
  });

  it("the wrong portal (another trip type's key) and a missing portal key are refused", async () => {
    const p = await parent(await paidTrip("domestic"));
    const wrong = await h.api.post("/api/payment/initiate", payBody(p), { cookie: p.cookie, headers: { "x-portal-key": KEYS.international_payment } });
    assert.equal(wrong.status, 403);
    assert.equal(wrong.body.error.code, "PORTAL_MISMATCH");
    const none = await h.api.post("/api/payment/initiate", payBody(p), { cookie: p.cookie });
    assert.equal(none.status, 403);
    assert.equal(none.body.error.code, "PORTAL_MISMATCH");
    assert.equal((await txnRows()).length, 0);
  });

  it("a trip that is not the portal's bound trip is refused", async () => {
    const p = await parent(await paidTrip("domestic"));
    await syncSchoolDetails(pool, p.trip.id, { isDeployed: false }); // the portal is now bound to some other trip
    const res = await pay(p);
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, "PORTAL_MISMATCH");
  });

  it("an amount (or currency or trip) sent by the client is rejected outright; the price is only ever the server's", async () => {
    const p = await parent(await paidTrip("domestic"));
    for (const extra of [{ amount: 1 }, { amountMinor: 1 }, { currency: "USD" }, { tripId: "x" }, { price: "0.01" }]) {
      const res = await pay(p, extra);
      assert.equal(res.status, 400, JSON.stringify(extra));
    }
    assert.equal((await txnRows()).length, 0);
    const ok = await pay(p);
    assert.equal(ok.body.payment.amountMinor, AMOUNTS.domestic_payment);
  });

  it("an unknown or malformed transaction id is a clear 404 / 400, and another parent's payment is invisible", async () => {
    const trip = await paidTrip("domestic");
    const mine = await parent(trip);
    const other = await parent(trip);
    const paid = (await pay(mine)).body.payment;
    assert.equal((await h.api.get("/api/payment/YEMDOESNOTEXIST000000/status", { cookie: mine.cookie })).status, 404);
    assert.equal((await h.api.get("/api/receipt/not-valid!", { cookie: mine.cookie })).status, 400);
    assert.equal((await h.api.get(`/api/receipt/${paid.txnid}`, { cookie: other.cookie })).status, 404);
    assert.equal((await h.api.get(`/api/payment/${paid.txnid}/status`, { cookie: other.cookie })).status, 404);
  });
});

suite("payment settings", () => {
  it("a portal whose amount is not configured is blocked with a clear error, and nothing is saved or submitted", async () => {
    await h.close();
    await start({ payments: { provider: "mock", amounts: { international_payment: 5000 } } });
    const p = await parent(await paidTrip("domestic"));
    const res = await pay(p);
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "PAYMENT_NOT_CONFIGURED");
    assert.equal((await txnRows()).length, 0);
    assert.equal(await formStatus(p), "draft");
  });

  it("with payment switched off every payment route answers 503, and a paid trip is submitted exactly as before", async () => {
    await h.close();
    await start({ payments: { provider: "disabled", amounts: AMOUNTS }, paymentProviderOverride: undefined });
    const p = await parent(await paidTrip("domestic"));
    const res = await pay(p);
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "PAYMENT_UNAVAILABLE");
    const trips = await h.api.get(`/api/onboarding?enrolment=${p.enrolmentId}`, { cookie: p.cookie });
    assert.equal(trips.body.trip.payment.status, "not_configured");
    const submit = await h.api.post("/api/onboarding/submit", { version: p.version, enrolmentId: p.enrolmentId, ...ACK }, { cookie: p.cookie });
    assert.equal(submit.status, 200, JSON.stringify(submit.body));
  });

  it("with payment on, a paid registration cannot be submitted directly; a non-paid one still can", async () => {
    const paid = await parent(await paidTrip("domestic"));
    const direct = await h.api.post("/api/onboarding/submit", { version: paid.version, enrolmentId: paid.enrolmentId, ...ACK }, { cookie: paid.cookie });
    assert.equal(direct.status, 409);
    assert.equal(direct.body.error.code, "PAYMENT_REQUIRED");
    assert.equal(await formStatus(paid), "draft");
    const free = await parent(await paidTrip("domestic", "none"));
    const ok = await h.api.post("/api/onboarding/submit", { version: free.version, enrolmentId: free.enrolmentId, ...ACK }, { cookie: free.cookie });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    const state = await h.api.get(`/api/onboarding?enrolment=${paid.enrolmentId}`, { cookie: paid.cookie });
    assert.equal(state.body.trip.payment.status, "mock");
  });

  it("amount parsing: rupees to paise, and the formats it refuses", () => {
    assert.equal(rupeesToMinor("12980"), 1298000);
    assert.equal(rupeesToMinor("12980.5"), 1298050);
    assert.equal(rupeesToMinor("12980.50"), 1298050);
    assert.equal(minorToRupees(1298050), "12980.50");
    for (const bad of ["", "0", "0.00", "-5", "12,980", "1e5", "abc", "12.345", "99999999", undefined, null, 5]) assert.equal(rupeesToMinor(bad), null, String(bad));
  });

  it("configuration: the mock needs an explicit second flag in production, amounts are read per portal, and bad ones are named", () => {
    const base = { DATABASE_URL: "postgresql://parents_portal_app:pw@localhost:5432/parents_portal_dev", OTP_HMAC_SECRET: "a".repeat(64), OTP_DELIVERY: "dev-console" };
    const dev = loadConfig({ ...base, NODE_ENV: "development", PAYMENT_PROVIDER: "mock", PAYMENT_MOCK_AMOUNT_DOMESTIC_PAYMENT: "12980", PAYMENT_MOCK_AMOUNT_INTERNATIONAL_PAYMENT: "oops" });
    assert.equal(dev.payments.provider, "mock");
    assert.deepEqual(dev.payments.amounts, { domestic_payment: 1298000 });
    assert.deepEqual(dev.payments.badAmounts, ["PAYMENT_MOCK_AMOUNT_INTERNATIONAL_PAYMENT"]);
    assert.equal(loadConfig({ ...base, NODE_ENV: "development" }).payments.provider, "disabled");
    const prod = {
      ...base, DATABASE_URL: "postgresql://parents_portal_app:pw@localhost:5432/portal_prod", NODE_ENV: "production", OTP_DELIVERY: "smtp",
      SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_SECURE: "false", SMTP_USER: "u", SMTP_PASSWORD: "p", SMTP_FROM: "a@example.com",
      PORTAL_BINDING_REQUIRED: "true", PORTAL_PROXY_SECRET_DOMESTIC_NONE: "p".repeat(40), TRUST_PROXY_HOPS: "1",
    };
    assert.equal(loadConfig(prod).payments.provider, "disabled", "off unless chosen");
    assert.throws(() => loadConfig({ ...prod, PAYMENT_PROVIDER: "mock" }), /PAYMENT_MOCK_ALLOW_PRODUCTION/);
    assert.equal(loadConfig({ ...prod, PAYMENT_PROVIDER: "mock", PAYMENT_MOCK_ALLOW_PRODUCTION: "true" }).payments.provider, "mock");
  });
});

suite("one payment per registration, whatever the client does", () => {
  it("a repeated request after success returns the same payment and creates nothing new", async () => {
    const p = await parent(await paidTrip("domestic"));
    const first = await pay(p);
    assert.equal(first.status, 201);
    const again = await pay(p);
    assert.equal(again.status, 200);
    assert.equal(again.body.payment.txnid, first.body.payment.txnid);
    assert.equal(again.body.payment.replayed, true);
    assert.equal((await txnRows()).length, 1);
  });

  it("two simultaneous requests make exactly one payment and one submission", async () => {
    const p = await parent(await paidTrip("domestic"));
    const results = await Promise.all([pay(p), pay(p), pay(p)]);
    const rows = await txnRows();
    assert.equal(rows.length, 1, JSON.stringify(results.map((r) => [r.status, r.body.error?.code])));
    assert.equal(rows[0].status, "MOCK_SUCCESS");
    for (const r of results) assert.ok([200, 201, 409].includes(r.status), String(r.status));
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(await formStatus(p), "submitted");
  });

  it("confirming an already settled payment again (a repeated callback) changes nothing", async () => {
    const p = await parent(await paidTrip("domestic"));
    const t = (await pay(p)).body.payment;
    const before = (await txnRows())[0];
    const replay = await h.services.payments.confirm(t.txnid);
    assert.equal(replay.status, "MOCK_SUCCESS");
    const after = (await txnRows())[0];
    assert.equal(after.receipt_id, before.receipt_id);
    assert.deepEqual(after.receipt_data, before.receipt_data);
    assert.equal((await txnRows()).length, 1);
  });

  it("a finished payment cannot be edited, and its registration cannot be deleted: not even the amount (no one can mark it paid or change the price)", async () => {
    const p = await parent(await paidTrip("domestic"));
    await pay(p);
    await assert.rejects(rawSet(p.enrolmentId, "payment_amount_minor = 1"), /successful payment cannot change/);
    await assert.rejects(rawSet(p.enrolmentId, "payment_status = 'FAILED', payment_failure_code = 'X'"), /successful payment cannot change/);
    await assert.rejects(rawSet(p.enrolmentId, "payment_txnid = 'ZZZZZZZZZZ'"), /successful payment cannot change/);
    await assert.rejects(pool.query("DELETE FROM onboarding_details WHERE id = $1", [p.enrolmentId]), /never deleted/);
    // the PDF status column is the one thing that may still change on a submitted registration
    await rawSet(p.enrolmentId, `pdf = '{"status":"pending"}'::jsonb`);
  });

  it("a pending payment's identity, amount and provider cannot be changed, and it cannot be removed", async () => {
    const p = await parent(await paidTrip("domestic"));
    await rawStart(p.enrolmentId);
    await assert.rejects(rawSet(p.enrolmentId, "payment_amount_minor = 5"), /cannot change/);
    await assert.rejects(rawSet(p.enrolmentId, "payment_txnid = 'ZZZZZZZZZZ'"), /cannot change/);
    await assert.rejects(rawSet(p.enrolmentId, "payment_provider = 'payu', payment_processing_mode = 'LIVE'"), /cannot change/);
    await assert.rejects(rawSet(p.enrolmentId, "payment_status = NULL, payment_txnid = NULL"), /cannot be removed/);
  });

  it("a transaction id can be used only once across all registrations", async () => {
    const trip = await paidTrip("domestic");
    const a = await parent(trip);
    const b = await parent(trip);
    await rawStart(a.enrolmentId, { txnid: "ZZSAME0000001" });
    await assert.rejects(rawStart(b.enrolmentId, { txnid: "ZZSAME0000001" }), /onboarding_details_payment_txnid_key/);
  });

  it("a payment can only be started on a draft registration, never on a submitted one", async () => {
    const p = await parent(await paidTrip("domestic", "none")); // submitted by the plain route
    await h.api.post("/api/onboarding/submit", { version: p.version, enrolmentId: p.enrolmentId, ...ACK }, { cookie: p.cookie });
    assert.equal(await formStatus(p), "submitted");
    await assert.rejects(rawStart(p.enrolmentId), /draft registration/);
  });

  it("while a payment is pending the answers cannot be changed or a second payment started; a stale pending payment expires and a new attempt works", async () => {
    const p = await parent(await paidTrip("domestic"));
    await rawStart(p.enrolmentId, { txnid: "ZZPENDING0001" });
    const save = await h.api.put("/api/onboarding", { tourType: "domestic", data: p.data, currentSection: "review", version: p.version, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
    assert.equal(save.status, 409);
    assert.equal(save.body.error.code, "PAYMENT_IN_PROGRESS");
    const second = await pay(p);
    assert.equal(second.status, 409);
    assert.equal(second.body.error.code, "PAYMENT_IN_PROGRESS");
    assert.equal(await formStatus(p), "draft");
    // abandoned for over half an hour: it expires, is kept in the history, and the parent can pay
    await rawSet(p.enrolmentId, "payment_updated_at = now() - interval '31 minutes'");
    const retry = await pay(p);
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    const [row] = await txnRows();
    assert.equal(row.status, "MOCK_SUCCESS");
    assert.equal(row.attempts, 2);
    assert.deepEqual(row.history.map((e) => [e.txnid, e.failureCode]), [["ZZPENDING0001", "EXPIRED"]]);
  });

  it("payment details are never part of the registration responses, the registration list or the registration PDF code", async () => {
    const p = await parent(await paidTrip("domestic"));
    const t = (await pay(p)).body.payment;
    const secrets = [t.txnid, "MOCK_SUCCESS", "payment_", "receipt", "YER", "SIMULATED"];
    const forms = JSON.stringify((await h.api.get(`/api/onboarding?enrolment=${p.enrolmentId}`, { cookie: p.cookie })).body);
    const list = JSON.stringify((await h.api.get("/api/enrolments", { cookie: p.cookie })).body);
    const session = JSON.stringify((await h.api.get("/api/auth/session", { cookie: p.cookie })).body);
    for (const text of [forms, list, session]) for (const needle of secrets) assert.ok(!text.includes(needle), `${needle} must not appear`);
    // and no registration or PDF module reads a payment column
    const { readdirSync, readFileSync } = await import("node:fs");
    const dir = new URL("../src/modules/onboarding/", import.meta.url);
    for (const f of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
      const code = readFileSync(new URL(f, dir), "utf8");
      assert.doesNotMatch(code, /payment_(txnid|receipt|status|amount|provider|history|submission|processing|verified|failure)/, `${f} must not read payment columns`);
    }
  });

  it("the old payment_transactions table is untouched and unused: nothing is written to it", async () => {
    const p = await parent(await paidTrip("domestic"));
    await pay(p);
    assert.equal((await pool.query("SELECT to_regclass('public.payment_transactions') AS t")).rows[0].t, "payment_transactions");
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM payment_transactions")).rows[0].n, 0);
  });

  it("a non-paid registration never gets payment data", async () => {
    const p = await parent(await paidTrip("domestic", "none"));
    const ok = await h.api.post("/api/onboarding/submit", { version: p.version, enrolmentId: p.enrolmentId, ...ACK }, { cookie: p.cookie });
    assert.equal(ok.status, 200);
    const row = (await pool.query("SELECT payment_status, payment_txnid, payment_attempts, payment_history FROM onboarding_details WHERE id = $1", [p.enrolmentId])).rows[0];
    assert.deepEqual(row, { payment_status: null, payment_txnid: null, payment_attempts: 0, payment_history: [] });
  });
});

suite("a payment that fails", () => {
  it("submits nothing, locks nothing, keeps the answers, issues no receipt, and a retry then works", async () => {
    const p = await parent(await paidTrip("domestic"));
    outcome = "CARD_DECLINED";
    const failed = await pay(p);
    assert.equal(failed.status, 402);
    assert.equal(failed.body.error.code, "PAYMENT_FAILED");
    assert.equal(await formStatus(p), "draft");
    const [row] = await txnRows();
    assert.equal(row.status, "FAILED");
    assert.equal(row.receipt_id, null);
    assert.equal((await h.api.get(`/api/receipt/${row.txnid}`, { cookie: p.cookie })).status, 409);
    const state = await h.api.get(`/api/onboarding?enrolment=${p.enrolmentId}`, { cookie: p.cookie });
    assert.equal(state.body.form.status, "draft");
    for (const [k, v] of Object.entries(p.data)) assert.equal(state.body.form.data[k], v, k); // every answer kept (the server also adds the computed age)
    // still editable: the answers can be saved again
    const resave = await h.api.put("/api/onboarding", { tourType: "domestic", data: p.data, currentSection: "review", version: state.body.form.version, enrolmentId: p.enrolmentId }, { cookie: p.cookie });
    assert.equal(resave.status, 200);
    // retry succeeds with a NEW transaction id; the failed attempt is moved into the registration's payment history
    outcome = "success";
    // a failed payment itself did not move the version the browser holds, so a retry needs no reload
    assert.equal(state.body.form.version, p.version);
    const retry = await pay({ ...p, version: resave.body.form.version });
    assert.equal(retry.status, 201, JSON.stringify(retry.body));
    assert.notEqual(retry.body.payment.txnid, row.txnid);
    assert.equal(await formStatus(p), "submitted");
    // one registration, one payment: the successful attempt is current, the failed one is kept in the history
    const rows = await txnRows();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].status, "MOCK_SUCCESS");
    assert.equal(rows[0].attempts, 2);
    assert.deepEqual(rows[0].history.map((e) => [e.txnid, e.failureCode]), [[row.txnid, "CARD_DECLINED"]]);
    assert.equal(rows[0].failure_code, null);
  });

  it("an incomplete form or a missing declaration never starts a payment", async () => {
    const p = await parent(await paidTrip("domestic"));
    const some = Object.keys(p.data)[0];
    const incomplete = await pay(p, { data: { ...p.data, [some]: "" } });
    assert.equal(incomplete.status, 422);
    assert.equal(incomplete.body.error.code, "FORM_INCOMPLETE");
    for (const over of [{ declarationAccepted: false }, { declarationAccepted: undefined }, { signatureName: "" }, { signatureName: "  " }]) {
      assert.equal((await pay(p, over)).status, 400, JSON.stringify(over));
    }
    assert.equal((await txnRows()).length, 0);
    assert.equal(await formStatus(p), "draft");
  });

  it("a stale form version is refused without a payment", async () => {
    const p = await parent(await paidTrip("domestic"));
    const res = await pay(p, { version: p.version + 7 });
    assert.equal(res.status, 409);
    assert.equal(res.body.error.code, "VERSION_CONFLICT");
    assert.equal((await txnRows()).length, 0);
  });
});
