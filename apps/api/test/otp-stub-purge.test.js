import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, afterEach, beforeEach, describe, it } from "node:test";
import { startApp } from "./harness.js";
import { createTestPool, resetTables } from "./helpers.js";

const pool = createTestPool();
const HOUR = 3_600_000;
const MIN = 60_000;
const apps = [];
let h;

const open = async (opts = {}) => {
  const app = await startApp({ db: opts.db ?? pool });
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

const otp = () => h.services.emailOtp;
const purge = () => otp().purgeAbandonedStubs();
const iso = (offsetMs) => new Date(h.clock().getTime() + offsetMs).toISOString();

/** One OTP entry as insertOtp() writes it, by default a code that expired a day ago. */
const entry = (over = {}) => ({
  id: randomUUID(),
  code_hash: "not-a-real-hash",
  created_at: iso(-25 * HOUR),
  expires_at: iso(-25 * HOUR + 5 * MIN),
  resend_available_at: iso(-25 * HOUR + 30_000),
  attempts: 0,
  max_attempts: 5,
  request_ip: null,
  verified_at: null,
  invalidated_at: null,
  verification_token_hash: null,
  verification_token_expires_at: null,
  verification_token_consumed_at: null,
  ...over,
});
const pendingOf = (registration) => ({ registration, registration_sends: [{ at: iso(-25 * HOUR), ip: null }] });

const REAL_HASH = "scrypt$1024$8$1$c2FsdHNhbHQ$aGFzaGhhc2g";
/** A login_details row, by default an abandoned parent stub idle for 25 hours with only a dead code. */
async function seed(email, o = {}) {
  const { role = "parent", first = "-", last = "-", verified = false, hash = null, sessions = [], pending = pendingOf(entry()), ageHours = 25 } = o;
  const { rows } = await pool.query(
    `INSERT INTO login_details (email_normalized, role, first_name, last_name, email_verified_at, password_hash, sessions, pending_otp, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, now() - make_interval(hours => $9::int), now() - make_interval(hours => $9::int))
     RETURNING id`,
    [email, role, first, last, verified ? new Date() : null, hash, JSON.stringify(sessions), pending === null ? null : JSON.stringify(pending), ageHours],
  );
  return rows[0].id;
}
const exists = async (email) => (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE email_normalized = $1", [email])).rows[0].n === 1;

describe("purging abandoned parent stubs", () => {
  it("deletes an old abandoned stub, whatever dead state its codes are in", async () => {
    await seed("expired@example.com");
    await seed("no-otp@example.com", { pending: null });
    await seed("invalidated@example.com", { pending: pendingOf(entry({ expires_at: iso(+HOUR), invalidated_at: iso(-26 * HOUR) })) });
    await seed("spent@example.com", {
      pending: pendingOf(entry({ verified_at: iso(-25 * HOUR), verification_token_hash: "h", verification_token_expires_at: iso(+HOUR), verification_token_consumed_at: iso(-25 * HOUR) })),
    });
    await seed("lapsed-authorisation@example.com", {
      pending: pendingOf(entry({ verified_at: iso(-25 * HOUR), verification_token_hash: "h", verification_token_expires_at: iso(-24 * HOUR) })),
    });
    assert.equal(await purge(), 5);
    for (const e of ["expired", "no-otp", "invalidated", "spent", "lapsed-authorisation"]) assert.equal(await exists(`${e}@example.com`), false, e);
  });

  it("keeps a stub younger than 24 hours, and the age counts from its last activity", async () => {
    await seed("recent@example.com", { ageHours: 23 });
    assert.equal(await purge(), 0);
    assert.equal(await exists("recent@example.com"), true);
  });

  it("never deletes a verified parent, even an old one, even one that looks like a stub", async () => {
    await h.signUp("real@example.com");
    await pool.query("UPDATE login_details SET updated_at = now() - interval '72 hours' WHERE email_normalized = 'real@example.com'");
    await seed("lookalike@example.com", { verified: true }); // placeholder names, but its email was verified
    assert.equal(await purge(), 0);
    assert.equal(await exists("real@example.com"), true);
    assert.equal(await exists("lookalike@example.com"), true);
  });

  it("keeps a stub with a live code", async () => {
    await seed("live-code@example.com", { pending: pendingOf(entry({ expires_at: iso(+5 * MIN) })) });
    assert.equal(await purge(), 0);
    assert.equal(await exists("live-code@example.com"), true);
  });

  it("keeps a stub with a live verification authorisation, and with an entry it cannot read", async () => {
    await seed("live-token@example.com", {
      pending: pendingOf(entry({ verified_at: iso(-MIN), verification_token_hash: "h", verification_token_expires_at: iso(+10 * MIN) })),
    });
    await seed("malformed@example.com", { pending: pendingOf(entry({ expires_at: null })) });
    assert.equal(await purge(), 0);
    assert.equal(await exists("live-token@example.com"), true);
    assert.equal(await exists("malformed@example.com"), true);
  });

  it("keeps a stub whose unconsumed verification authorisation has no expiry: a missing expiry is never read as expired", async () => {
    await seed("no-token-expiry@example.com", {
      pending: pendingOf(entry({ verified_at: iso(-25 * HOUR), verification_token_hash: "h", verification_token_expires_at: null, verification_token_consumed_at: null })),
    });
    assert.equal(await purge(), 0);
    assert.equal(await exists("no-token-expiry@example.com"), true);
  });

  it("one live entry is enough to keep the stub, even next to dead ones", async () => {
    await seed("mixed@example.com", { pending: { ...pendingOf(entry()), login: entry({ expires_at: iso(+5 * MIN) }) } });
    assert.equal(await purge(), 0);
    assert.equal(await exists("mixed@example.com"), true);
  });

  it("keeps a stub that has an onboarding_details row, and does not fail the other deletions in the pass", async () => {
    const id = await seed("enrolled@example.com");
    await pool.query("INSERT INTO onboarding_details (login_id, participant_role, tour_type, payment_mode) VALUES ($1, 'student', 'domestic', 'none')", [id]);
    await seed("abandoned@example.com");
    assert.equal(await purge(), 1);
    assert.equal(await exists("enrolled@example.com"), true);
    assert.equal(await exists("abandoned@example.com"), false);
  });

  for (const [label, over] of [
    ["has a password", { hash: REAL_HASH }],
    ["has a session entry, even a revoked one", { sessions: [{ id: "s1", revoke_reason: "logout" }] }],
    ["has real names", { first: "Asha", last: "Rao" }],
    ["has only one placeholder name", { first: "-", last: "Rao" }],
  ]) {
    it(`keeps an old stub-like row that ${label}`, async () => {
      await seed("guarded@example.com", over);
      assert.equal(await purge(), 0);
      assert.equal(await exists("guarded@example.com"), true);
    });
  }

  it("leaves staff and system rows alone, however old and however much they look like a stub", async () => {
    for (const role of ["sales", "teacher", "team_lead"]) await seed(`${role}@example.com`, { role });
    const sentinel = (await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role = 'system'")).rows[0].n;
    assert.ok(sentinel >= 1, "the rate-limit sentinel exists");
    await pool.query("UPDATE login_details SET updated_at = now() - interval '72 hours' WHERE role = 'system'");
    assert.equal(await purge(), 0);
    for (const role of ["sales", "teacher", "team_lead"]) assert.equal(await exists(`${role}@example.com`), true, role);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details WHERE role = 'system'")).rows[0].n, sentinel);
  });

  it("is safe to run again and again: later runs find nothing", async () => {
    for (let i = 0; i < 3; i++) await seed(`old${i}@example.com`);
    await seed("recent@example.com", { ageHours: 1 });
    assert.deepEqual([await purge(), await purge(), await purge()], [3, 0, 0]);
    assert.equal(await exists("recent@example.com"), true);
  });

  it("is safe to run from several instances at once: every stub is deleted once, nobody fails", async () => {
    for (let i = 0; i < 12; i++) await seed(`old${i}@example.com`);
    const results = await Promise.all(Array.from({ length: 6 }, () => purge()));
    assert.equal(results.reduce((a, b) => a + b, 0), 12);
    assert.equal((await pool.query("SELECT count(*)::int AS n FROM login_details WHERE first_name = '-'")).rows[0].n, 0);
  });

  it("runs from the housekeeping flow (the auth service's purgeExpired)", async () => {
    await seed("old@example.com");
    await h.services.auth.purgeExpired();
    assert.equal(await exists("old@example.com"), false);
  });
});

describe("an OTP send and the purge never lose a code", () => {
  // send() issues a new code only when no code is pending, and an expired but not invalidated code still counts as pending
  // (only an explicit resend replaces it). So the stubs below have no OTP entry at all: old, abandoned, and open to a new send.
  // No entry also matters for the race: issueNew() first runs purgeCreatedBefore(), which updates (so incidentally locks) any
  // row holding an entry older than 24 hours. A row with no entry is the one only insertOtp()'s own row lock protects.
  const reopenable = () => ({ pending: null });

  it("a send racing the purge of the same old stub always stores the code it sends", async () => {
    for (let i = 0; i < 15; i++) {
      const email = `race${i}@example.com`;
      await seed(email, reopenable());
      const [sent] = await Promise.all([otp().send({ email, purpose: "registration" }), purge(), purge(), purge()]);
      assert.equal(sent.alreadySent, false, email);
      const code = h.sender.sent.filter((m) => m.email === email).at(-1).code;
      const verified = await otp().verify({ email, purpose: "registration", code });
      assert.equal(verified.verified, true, `${email}: the emailed code must be verifiable`);
    }
  });

  it("a purge forced to run between the stub insert and the OTP write cannot take the row (deterministic interleaving)", async () => {
    // Wraps the send's connection so that, right after the stub INSERT ... ON CONFLICT statement, a purge runs on ANOTHER
    // connection (the pool) while the send's transaction is still open. That is the exact window where a purge used to be
    // able to delete the row and leave the OTP UPDATE with nothing to update.
    let purgedInTheWindow = null;
    let racing;
    const interleaving = {
      query: (...args) => pool.query(...args),
      async connect() {
        const client = await pool.connect();
        const real = client.query.bind(client);
        const release = client.release.bind(client);
        client.query = async (sql, ...rest) => {
          const result = await real(sql, ...rest);
          if (typeof sql === "string" && /INSERT INTO login_details \(email_normalized, role, first_name, last_name\)/.test(sql)) {
            purgedInTheWindow = await racing.services.emailOtp.purgeAbandonedStubs();
          }
          return result;
        };
        client.release = (...args) => {
          delete client.query;
          delete client.release;
          return release(...args);
        };
        return client;
      },
    };
    racing = await open({ db: interleaving });
    await seed("window@example.com", reopenable());
    const res = await racing.api.post("/api/email-otp/send", { email: "window@example.com", purpose: "registration" });
    assert.equal(purgedInTheWindow, 0, "the purge skipped the row the send holds");
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const code = racing.sender.last().code;
    assert.equal((await racing.services.emailOtp.verify({ email: "window@example.com", purpose: "registration", code })).verified, true, "the emailed code was stored");
  });

  it("a fresh send protects the stub from the purge from then on", async () => {
    await seed("again@example.com", reopenable());
    assert.equal((await otp().send({ email: "again@example.com", purpose: "registration" })).alreadySent, false);
    assert.equal(await purge(), 0);
    assert.equal(await exists("again@example.com"), true);
  });

  it("a send whose code could not be stored fails, sends nothing, and leaves nothing behind", async () => {
    // Simulates the row vanishing before the OTP write: that UPDATE reports no row changed.
    const dropsOtpWrite = {
      query: (...args) => pool.query(...args),
      async connect() {
        const client = await pool.connect();
        const real = client.query.bind(client);
        const release = client.release.bind(client);
        client.query = (sql, ...rest) =>
          typeof sql === "string" && /UPDATE login_details\s+SET pending_otp = COALESCE\(pending_otp, '\{\}'\)\s+\|\| jsonb_build_object/.test(sql)
            ? Promise.resolve({ rowCount: 0, rows: [] })
            : real(sql, ...rest);
        client.release = (...args) => {
          delete client.query;
          delete client.release;
          return release(...args);
        };
        return client;
      },
    };
    const broken = await open({ db: dropsOtpWrite });
    const res = await broken.api.post("/api/email-otp/send", { email: "lost@example.com", purpose: "registration" });
    assert.equal(res.status, 503);
    assert.equal(res.body.error.code, "OTP_NOT_STORED");
    assert.equal(broken.sender.sent.length, 0, "no code was emailed");
    assert.equal(await exists("lost@example.com"), false, "the whole send was rolled back");
  });

  it("staff_password for an email with no account still stores nothing and still succeeds (identical answers for every email)", async () => {
    const answer = await otp().send({ email: "nobody@example.com", purpose: "staff_password", delivery: "none" });
    assert.equal(answer.alreadySent, false);
    assert.equal(await exists("nobody@example.com"), false, "no stub is created for staff codes");
  });
});
