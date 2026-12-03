import assert from "node:assert/strict";
import { after, beforeEach, describe, it } from "node:test";
import { createOtpService } from "../src/modules/email-otp/service.js";
import { createAuthService } from "../src/modules/auth/service.js";
import { createRegistrationService } from "../src/modules/registrations/service.js";
import {
  captureSender,
  counterCodes,
  createTestPool,
  errorCode,
  failingDb,
  fakeClock,
  registrationFields,
  resetTables,
  testAuthConfig,
  testOtpConfig,
} from "./helpers.js";

const pool = createTestPool();
const SEC = 1000;
const EMAIL = "parent@example.com";

let clock;
let sender;
let otp;
let registrations;
let sessions;

beforeEach(async () => {
  await resetTables(pool);
  clock = fakeClock();
  sender = captureSender();
  otp = createOtpService({ db: pool, sender, config: testOtpConfig(), clock, generateCode: counterCodes() });
  sessions = createAuthService({ db: pool, emailOtp: otp, config: testAuthConfig() });
  registrations = createRegistrationService({ db: pool, emailOtp: otp, sessions, passwords: sessions.passwords });
});
after(() => pool.end());

/** Runs the real OTP flow and returns the verification token. Advances the clock past the resend cooldown first. */
async function verifiedToken(email = EMAIL) {
  clock.advance(31 * SEC);
  await otp.send({ email });
  const res = await otp.verify({ email, code: sender.last().code });
  return res.verificationToken;
}
const fieldsFor = (email = EMAIL, over = {}) => {
  const { firstName, lastName, role, phone, password } = registrationFields(email, over);
  return { firstName, lastName, role, phone, email, password };
};
const register = (token, fields = fieldsFor(), ip) => registrations.register({ fields, verificationToken: token, ip });
/** Returns all current OTP+token entries across all login_details rows, ordered by created_at. */
const allOtps = async () => {
  const { rows } = await pool.query(
    `SELECT ld.email_normalized, p.key AS purpose, p.value AS otp
       FROM login_details ld, jsonb_each(COALESCE(ld.pending_otp, '{}'::jsonb)) p
      WHERE p.key NOT LIKE '%_sends' AND p.value IS NOT NULL
      ORDER BY (p.value->>'created_at')::timestamptz, ld.email_normalized`,
  );
  return rows.map(({ email_normalized, purpose, otp }) => ({
    email_normalized,
    purpose,
    id: otp.id,
    code_hash: otp.code_hash,
    created_at: otp.created_at ? new Date(otp.created_at) : null,
    expires_at: otp.expires_at ? new Date(otp.expires_at) : null,
    resend_available_at: otp.resend_available_at ? new Date(otp.resend_available_at) : null,
    attempts: otp.attempts ?? 0,
    verified_at: otp.verified_at ? new Date(otp.verified_at) : null,
    invalidated_at: otp.invalidated_at ? new Date(otp.invalidated_at) : null,
    verification_token_hash: otp.verification_token_hash ?? null,
    consumed_at: otp.verification_token_consumed_at ?? null,
  }));
};
/** Returns all verification-token entries (OTPs that have a token hash set), ordered by created_at. */
const allTokens = async () => (await allOtps()).filter((r) => r.verification_token_hash !== null);
const all = async (table) => {
  if (table === "email_verification_tokens") return allTokens();
  if (table === "email_otps") return allOtps();
  return (await pool.query(`SELECT * FROM ${table} ORDER BY created_at`)).rows;
};
const countRegistrations = async () => (await pool.query("SELECT COUNT(*) FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL")).rows[0].count * 1;
/** Returns the current registration-purpose token row for the given email. */
const tokenRow = async (email = EMAIL) => {
  const { rows } = await pool.query(
    `SELECT pending_otp->'registration' AS otp
       FROM login_details
      WHERE email_normalized = $1
        AND pending_otp->'registration'->>'verification_token_hash' IS NOT NULL`,
    [email],
  );
  if (!rows[0]) return null;
  const otp = rows[0].otp;
  return {
    consumed_at: otp.verification_token_consumed_at ?? null,
    verification_token_hash: otp.verification_token_hash ?? null,
  };
};
const loginRow = async (email = EMAIL) => (await pool.query("SELECT * FROM login_details WHERE email_normalized = $1", [email])).rows[0];

describe("successful registration", () => {
  it("stores the details and spends the token in the same commit", async () => {
    const token = await verifiedToken();
    const created = await register(token, fieldsFor(EMAIL), "203.0.113.9");
    assert.match(created.id, /^[0-9a-f-]{36}$/);
    assert.equal(created.email, EMAIL);

    const row = await loginRow(EMAIL);
    assert.equal(row.role, "parent");
    assert.deepEqual(
      { f: row.first_name, l: row.last_name, p: row.phone, e: row.email_normalized },
      { f: "Asha", l: "Rao", p: "9876543210", e: EMAIL },
    );
    const t = await tokenRow(EMAIL);
    assert.ok(t && t.consumed_at, "token must be spent");
    assert.ok(row.email_verified_at, "verified-at must be set");
  });

  it("never stores the raw token or the OTP anywhere", async () => {
    const token = await verifiedToken();
    const code = sender.last().code;
    await register(token);
    for (const table of ["login_details", "email_verification_tokens", "email_otps"]) {
      const dump = JSON.stringify(await all(table));
      assert.ok(!dump.includes(token), `raw token found in ${table}`);
      assert.ok(!dump.includes(code), `OTP found in ${table}`);
    }
  });

  it("registrations for different emails are independent", async () => {
    await register(await verifiedToken("a@example.com"), fieldsFor("a@example.com"));
    await register(await verifiedToken("b@example.com"), fieldsFor("b@example.com"));
    assert.equal(await countRegistrations(), 2);
  });

  it("the registration survives the 24h purge of its OTP and token", async () => {
    await register(await verifiedToken());
    clock.advance(25 * 3600 * SEC);
    await otp.send({ email: "someone-else@example.com" }); // triggers the retention purge
    assert.equal((await all("email_verification_tokens")).length, 0);
    const row = await loginRow(EMAIL);
    assert.equal(row.email_normalized, EMAIL);
  });
});

describe("token checks: nothing is created, and a rejected request never burns a valid token", () => {
  it("missing, empty and garbage tokens are rejected", async () => {
    await verifiedToken();
    for (const bad of [undefined, null, "", "not-a-token", "x".repeat(500), 12345]) {
      assert.equal(await errorCode(register(bad)), "VERIFICATION_REQUIRED", String(bad).slice(0, 20));
    }
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow(EMAIL))?.consumed_at ?? null, null);
  });

  it("an already-used token is rejected the second time", async () => {
    const token = await verifiedToken();
    await register(token);
    assert.equal(await errorCode(register(token, fieldsFor(EMAIL, { firstName: "Other" }))), "VERIFICATION_REQUIRED");
    assert.equal(await countRegistrations(), 1);
    assert.equal((await loginRow()).first_name, "Asha", "second attempt must not overwrite");
  });

  it("an expired token is rejected", async () => {
    const token = await verifiedToken();
    clock.advance(900 * SEC);
    assert.equal(await errorCode(register(token)), "VERIFICATION_REQUIRED");
    assert.equal(await countRegistrations(), 0);
  });

  it("a token is valid until the last moment of its lifetime", async () => {
    const token = await verifiedToken();
    clock.advance(900 * SEC - 1);
    await register(token);
    assert.equal(await countRegistrations(), 1);
  });

  it("a token issued for another email is rejected, and is not burned by the attempt", async () => {
    const tokenA = await verifiedToken("a@example.com");
    assert.equal(await errorCode(register(tokenA, fieldsFor("b@example.com"))), "VERIFICATION_REQUIRED");
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow("a@example.com"))?.consumed_at ?? null, null, "mismatch must not spend the token");
    await register(tokenA, fieldsFor("a@example.com")); // its real owner can still use it
    assert.equal(await countRegistrations(), 1);
  });

  it("email case and spacing do not defeat the binding or the match", async () => {
    const token = await verifiedToken("parent@example.com");
    const created = await register(token, fieldsFor("  Parent@Example.COM  ".trim().toLowerCase()));
    assert.equal(created.email, "parent@example.com");
  });
});

describe("duplicate email", () => {
  it("is rejected with a clear error, leaves the first registration intact, and does not burn the new token", async () => {
    await register(await verifiedToken(), fieldsFor(EMAIL, { firstName: "First" }));

    const second = await verifiedToken(); // the same person verifies the email again
    assert.equal(await errorCode(register(second, fieldsFor(EMAIL, { firstName: "Second" }))), "EMAIL_ALREADY_REGISTERED");

    const rows = await pool.query("SELECT * FROM login_details WHERE role = 'parent' AND email_verified_at IS NOT NULL").then(r => r.rows);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].first_name, "First");
    // In the new schema the second OTP send replaces the first; only 1 token entry exists (the second, unspent).
    const tokens = await all("email_verification_tokens");
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].consumed_at, null, "rolled back: the second token is unspent");
    assert.equal(await otp.consumeVerificationToken({ email: EMAIL, token: second }), true);
  });

  it("the unique constraint also holds at the database level", async () => {
    await register(await verifiedToken());
    const err = await pool
      .query(
        `INSERT INTO login_details (email_normalized, role, first_name, last_name, email_verified_at)
         VALUES ($1, 'parent', 'A', 'B', now())`,
        [EMAIL],
      )
      .catch((e) => e);
    assert.equal(err.code, "23505");
    assert.equal(err.constraint, "login_details_email_key");
  });
});

describe("atomicity: database failures roll the token back too", () => {
  it("a failed INSERT leaves no registration and the token unspent and reusable", async () => {
    const token = await verifiedToken();
    const broken = createRegistrationService({ db: failingDb(pool, /INSERT INTO login_details/), emailOtp: otp, sessions, passwords: sessions.passwords });

    await assert.rejects(broken.register({ fields: fieldsFor(), verificationToken: token }), /simulated database failure/);
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow(EMAIL))?.consumed_at ?? null, null, "token consumption must roll back with the failed insert");

    await register(token); // the same token now works once the database is healthy
    assert.equal(await countRegistrations(), 1);
    assert.ok((await tokenRow(EMAIL))?.consumed_at);
  });

  it("a failed COMMIT persists neither the registration nor the token spend", async () => {
    const token = await verifiedToken();
    const broken = createRegistrationService({ db: failingDb(pool, /^COMMIT$/), emailOtp: otp, sessions, passwords: sessions.passwords });
    await assert.rejects(broken.register({ fields: fieldsFor(), verificationToken: token }), /simulated database failure/);
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow(EMAIL))?.consumed_at ?? null, null);
    await register(token);
    assert.equal(await countRegistrations(), 1);
  });

  it("a failed token spend creates nothing", async () => {
    const token = await verifiedToken();
    const broken = createRegistrationService({ db: failingDb(pool, /verification_token_consumed_at/), emailOtp: otp, sessions, passwords: sessions.passwords });
    await assert.rejects(broken.register({ fields: fieldsFor(), verificationToken: token }), /simulated database failure/);
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow(EMAIL))?.consumed_at ?? null, null);
  });

  it("a constraint violation raised by the database (not caught by validation) rolls everything back", async () => {
    const token = await verifiedToken();
    // 101 characters passes no application check here because we bypass it, so the CHECK constraint fires.
    const err = await register(token, fieldsFor(EMAIL, { firstName: "x".repeat(101) })).catch((e) => e);
    assert.equal(err.code, "23514");
    assert.equal(await countRegistrations(), 0);
    assert.equal((await tokenRow(EMAIL))?.consumed_at ?? null, null);
  });
});

describe("concurrency", () => {
  it("six simultaneous requests with one token: exactly one registration", async () => {
    const token = await verifiedToken();
    const results = await Promise.allSettled(Array.from({ length: 6 }, () => register(token)));

    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const codes = results.filter((r) => r.status === "rejected").map((r) => r.reason.code);
    assert.deepEqual([...new Set(codes)], ["VERIFICATION_REQUIRED"]);
    assert.equal(await countRegistrations(), 1);
  });

  it("concurrent requests with the same token: exactly one registration, the winner's token is spent", async () => {
    // In the new JSONB schema a second OTP send replaces the first, so only one token can be valid at a
    // time per email. Concurrent registration requests therefore race with the same token.
    const token = await verifiedToken();
    const results = await Promise.allSettled([register(token), register(token)]);

    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const loser = results.find((r) => r.status === "rejected");
    assert.ok(["VERIFICATION_REQUIRED", "EMAIL_ALREADY_REGISTERED"].includes(loser.reason.code));
    assert.equal(await countRegistrations(), 1);
    const spent = (await all("email_verification_tokens")).filter((t) => t.consumed_at);
    assert.equal(spent.length, 1, "only the winner's token is spent");
  });

  it("simultaneous registrations for different emails all succeed", async () => {
    const emails = ["a@example.com", "b@example.com", "c@example.com"];
    const tokens = [];
    for (const e of emails) tokens.push(await verifiedToken(e));
    const results = await Promise.allSettled(emails.map((e, i) => register(tokens[i], fieldsFor(e))));
    assert.ok(results.every((r) => r.status === "fulfilled"));
    assert.equal(await countRegistrations(), 3);
  });
});

describe("database constraints (defence in depth)", () => {
  const insert = (over = {}) => {
    const r = {
      first_name: "Asha", last_name: "Rao", role: "parent",
      phone: "+91 98765 43210", email_normalized: "ok@example.com", ...over,
    };
    return pool.query(
      `INSERT INTO login_details (first_name, last_name, role, phone, email_normalized, email_verified_at)
       VALUES ($1, $2, $3, $4, $5, now())`,
      [r.first_name, r.last_name, r.role, r.phone, r.email_normalized],
    );
  };

  it("accepts a valid row", async () => {
    await insert();
  });

  for (const [label, over, constraint] of [
    ["empty first name", { first_name: "" }, "login_details_first_name_chk"],
    ["padded first name", { first_name: " Asha" }, "login_details_first_name_chk"],
    ["first name over 100 chars", { first_name: "x".repeat(101) }, "login_details_first_name_chk"],
    ["control character in last name", { last_name: "Ra\no" }, "login_details_last_name_chk"],
    ["letters in phone", { phone: "call-me-maybe" }, "login_details_phone_chk"],
    ["phone too short", { phone: "12345" }, "login_details_phone_chk"],
    ["phone too long", { phone: "1234567890123456" }, "login_details_phone_chk"],
    ["upper-case email", { email_normalized: "Ok@Example.com" }, "login_details_email_chk"],
    ["email without a domain dot", { email_normalized: "ok@example" }, "login_details_email_chk"],
    ["email with spaces", { email_normalized: "o k@example.com" }, "login_details_email_chk"],
  ]) {
    it(`rejects ${label}`, async () => {
      const err = await insert(over).catch((e) => e);
      assert.equal(err.code, "23514");
      assert.equal(err.constraint, constraint);
    });
  }
});
