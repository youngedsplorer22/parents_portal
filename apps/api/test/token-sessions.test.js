import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, beforeEach, describe, it } from "node:test";
import { createTokenSessions } from "../src/modules/sessions/token-sessions.js";
import { createTestPool, resetTables } from "./helpers.js";

// The engine behind both parent and staff sign-in: a short-lived ACCESS token for every request, and a one-time-use
// REFRESH token that renews it. Both are random and opaque; only keyed hashes are stored. Every rule below is about
// what a stolen, replayed, expired or raced token can and cannot do.
//
// Sessions are stored as a JSONB array in login_details.sessions (five-table schema).

const pool = createTestPool();
after(() => pool.end());
const SECRET = "a".repeat(64);
const POLICY = { accessTtlSeconds: 900, idleTimeoutSeconds: 3 * 86400, absoluteTtlSeconds: 7 * 86400, reuseGraceSeconds: 20 };
let sessions;
let ownerId;

beforeEach(async () => {
  await resetTables(pool);
  ownerId = (await pool.query(
    "INSERT INTO login_details (email_normalized, role, first_name, last_name) VALUES ('p@example.com', 'parent', 'A', 'B') RETURNING id",
  )).rows[0].id;
  sessions = make();
});
function make(policy = POLICY) {
  return createTokenSessions({ db: pool, secret: SECRET, domain: "session-token-v1", sessions: "auth_sessions", refreshTokens: "auth_refresh_tokens", owner: "registration_id", policy });
}
async function signIn(s = sessions) {
  const client = await pool.connect();
  try {
    return await s.createIn(client, ownerId);
  } finally {
    client.release();
  }
}

/** Read the session object from login_details.sessions JSONB by session UUID. */
const sessionRow = async (sessionId) => {
  const { rows } = await pool.query("SELECT sessions FROM login_details WHERE id = $1", [ownerId]);
  return rows[0]?.sessions?.find((s) => s.id === sessionId) ?? undefined;
};

/** Read refresh token rows for a session from the JSONB array. */
const refreshRows = async (sessionId) => {
  const s = await sessionRow(sessionId);
  return s?.refresh_tokens ?? [];
};

/** Manipulate the JSONB for a specific session's field (for time-based tests). */
const ageSession = async (sessionId, patchFn) => {
  const { rows } = await pool.query("SELECT sessions FROM login_details WHERE id = $1 FOR UPDATE", [ownerId]);
  const updated = rows[0].sessions.map((s) => s.id === sessionId ? patchFn(s) : s);
  await pool.query("UPDATE login_details SET sessions = $2 WHERE id = $1", [ownerId, JSON.stringify(updated)]);
};

const ageAllSessions = async (patchFn) => {
  const { rows } = await pool.query("SELECT sessions FROM login_details WHERE id = $1 FOR UPDATE", [ownerId]);
  const updated = rows[0].sessions.map(patchFn);
  await pool.query("UPDATE login_details SET sessions = $2 WHERE id = $1", [ownerId, JSON.stringify(updated)]);
};

const ageRefreshToken = async (sessionId, rtPatchFn) => {
  await ageSession(sessionId, (s) => ({ ...s, refresh_tokens: s.refresh_tokens.map(rtPatchFn) }));
};

describe("signing in", () => {
  it("issues a random access token and a random refresh token; only their keyed hashes are stored", async () => {
    const out = await signIn();
    assert.match(out.access.token, /^[A-Za-z0-9_-]{43}$/);
    assert.match(out.refresh.token, /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(out.access.token, out.refresh.token);
    const row = await sessionRow(out.sessionId);
    const dump = JSON.stringify([row, await refreshRows(out.sessionId)]);
    assert.ok(!dump.includes(out.access.token) && !dump.includes(out.refresh.token), "no plaintext token in the database");
    assert.match(row.access_token_hash, /^[0-9a-f]{64}$/);
  });

  it("the access token lives 15 minutes, the refresh token until the inactivity limit, the session until its absolute limit", async () => {
    const out = await signIn();
    assert.equal(out.access.maxAgeSeconds, 900);
    assert.equal(out.refresh.maxAgeSeconds, 3 * 86400);
    const row = await sessionRow(out.sessionId);
    const rt = (await refreshRows(out.sessionId))[0];
    const span = (a, b) => Math.round((new Date(a) - new Date(b)) / 1000);
    assert.ok(span(row.access_expires_at, row.created_at) >= 898 && span(row.access_expires_at, row.created_at) <= 902);
    assert.ok(span(row.expires_at, row.created_at) >= 7 * 86400 - 2 && span(row.expires_at, row.created_at) <= 7 * 86400 + 2);
    assert.ok(span(rt.expires_at, row.created_at) >= 3 * 86400 - 2 && span(rt.expires_at, row.created_at) <= 3 * 86400 + 2);
  });

  it("access and refresh tokens use different hash domains (an access token can never pass as a refresh token)", async () => {
    const out = await signIn();
    assert.equal((await sessions.refresh(out.access.token)).status, "invalid");
    assert.equal(await sessions.sessionForAccess(pool, out.refresh.token), null);
  });
});

describe("the access token", () => {
  it("is accepted while fresh, and refused once expired, revoked, or past the absolute limit", async () => {
    const out = await signIn();
    assert.deepEqual(await sessions.sessionForAccess(pool, out.access.token), { sessionId: out.sessionId, ownerId });
    // Expire the access token
    await ageSession(out.sessionId, (s) => ({ ...s, access_expires_at: new Date(Date.now() - 1000).toISOString() }));
    assert.equal(await sessions.sessionForAccess(pool, out.access.token), null, "expired");
    // New sign-in, revoke it
    const two = await signIn();
    await ageSession(two.sessionId, (s) => ({ ...s, revoke_reason: "logout" }));
    assert.equal(await sessions.sessionForAccess(pool, two.access.token), null, "revoked");
    // New sign-in, expire the absolute limit
    const three = await signIn();
    await ageSession(three.sessionId, (s) => ({
      ...s,
      expires_at: new Date(Date.now() - 1000).toISOString(),
      access_expires_at: new Date(Date.now() + 300000).toISOString(),
    }));
    assert.equal(await sessions.sessionForAccess(pool, three.access.token), null, "past the absolute limit");
  });

  it("refuses junk, empty and wrong-shape tokens without touching anything", async () => {
    for (const t of [null, undefined, "", "x", "a".repeat(43), "' OR 1=1 --"]) assert.equal(await sessions.sessionForAccess(pool, t), null);
  });
});

describe("refreshing", () => {
  it("issues a NEW access token and a NEW refresh token; the old access token stops working at once", async () => {
    const out = await signIn();
    const r = await sessions.refresh(out.refresh.token);
    assert.equal(r.status, "ok");
    assert.equal(r.ownerId, ownerId);
    assert.equal(r.sessionId, out.sessionId, "the same sign-in continues");
    assert.notEqual(r.access.token, out.access.token);
    assert.notEqual(r.refresh.token, out.refresh.token);
    assert.equal(await sessions.sessionForAccess(pool, out.access.token), null, "the replaced access token is dead");
    assert.ok(await sessions.sessionForAccess(pool, r.access.token));
  });

  it("each refresh token works once (rotation): the old one is marked used", async () => {
    const out = await signIn();
    await sessions.refresh(out.refresh.token);
    const rts = await refreshRows(out.sessionId);
    assert.equal(rts.length, 2);
    assert.ok(rts[0].used_at, "the first one is spent");
    assert.equal(rts[1].used_at, null);
  });

  it("refreshing moves the inactivity limit forward but NEVER past the absolute limit", async () => {
    const out = await signIn();
    // Shorten the absolute limit to 1 hour to test capping
    await ageSession(out.sessionId, (s) => ({ ...s, expires_at: new Date(Date.now() + 3600000).toISOString() }));
    const r = await sessions.refresh(out.refresh.token);
    const rts = await refreshRows(out.sessionId);
    const latest = rts[rts.length - 1];
    const session = await sessionRow(out.sessionId);
    assert.ok(new Date(latest.expires_at) <= new Date(session.expires_at), "the new refresh token ends with the session");
    assert.ok(new Date(session.access_expires_at) <= new Date(session.expires_at), "so does the access token");
    assert.ok(r.refresh.maxAgeSeconds <= 3600 && r.access.maxAgeSeconds <= 900);
  });

  it("after the absolute limit nothing renews the session, however recently it was used", async () => {
    const out = await signIn();
    await ageSession(out.sessionId, (s) => ({ ...s, expires_at: new Date(Date.now() - 1000).toISOString() }));
    assert.equal((await sessions.refresh(out.refresh.token)).status, "expired");
  });

  it("a refresh token unused for longer than the inactivity limit has expired", async () => {
    const out = await signIn();
    await ageRefreshToken(out.sessionId, (rt) => ({ ...rt, expires_at: new Date(Date.now() - 1000).toISOString() }));
    assert.equal((await sessions.refresh(out.refresh.token)).status, "expired");
  });

  it("a revoked session can't be refreshed", async () => {
    const out = await signIn();
    await ageSession(out.sessionId, (s) => ({ ...s, revoke_reason: "logout" }));
    assert.equal((await sessions.refresh(out.refresh.token)).status, "expired");
  });

  it("an unknown or malformed refresh token is simply invalid", async () => {
    for (const t of [null, "", "x", "b".repeat(43), "' OR 1=1 --"]) assert.equal((await sessions.refresh(t)).status, "invalid");
  });
});

describe("replay and races", () => {
  it("reusing a spent refresh token after the grace window is a replay: the WHOLE sign-in is revoked", async () => {
    const out = await signIn();
    const r1 = await sessions.refresh(out.refresh.token);
    // Age the used_at so it is outside the grace window
    await ageRefreshToken(out.sessionId, (rt) => rt.used_at ? { ...rt, used_at: new Date(Date.now() - 60000).toISOString() } : rt);
    const replay = await sessions.refresh(out.refresh.token);
    assert.equal(replay.status, "reused");
    assert.equal(replay.ownerId, ownerId);
    const row = await sessionRow(out.sessionId);
    assert.equal(row.revoke_reason, "refresh_reuse");
    assert.equal(await sessions.sessionForAccess(pool, r1.access.token), null, "the legitimate holder's newest access token dies too");
    assert.equal((await sessions.refresh(r1.refresh.token)).status, "expired", "and so does the newest refresh token");
  });

  it("two refreshes with the same token at the same moment: one wins, the other is told it was a race (no revocation, nothing issued)", async () => {
    const out = await signIn();
    const results = await Promise.all([sessions.refresh(out.refresh.token), sessions.refresh(out.refresh.token), sessions.refresh(out.refresh.token)]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["ok", "race", "race"]);
    assert.ok(results.filter((r) => r.status === "race").every((r) => !r.access && !r.refresh), "a race answer carries no tokens");
    const row = await sessionRow(out.sessionId);
    assert.equal(row.revoke_reason, null);
    assert.equal((await refreshRows(out.sessionId)).length, 2, "exactly one rotation happened");
  });

  it("a race inside the grace window never gives the caller anything usable, so it is no help to an attacker", async () => {
    const out = await signIn();
    await sessions.refresh(out.refresh.token);
    const raced = await sessions.refresh(out.refresh.token);
    assert.equal(raced.status, "race");
    assert.equal(raced.access, undefined);
  });
});

describe("revoking", () => {
  it("logout by access token, by refresh token, or by either alone, revokes the sign-in (and nothing else)", async () => {
    const a = await signIn();
    const b = await signIn();
    const c = await signIn();
    assert.equal(await sessions.revoke({ accessToken: a.access.token }, "logout"), a.sessionId);
    assert.equal(await sessions.revoke({ refreshToken: b.refresh.token }, "logout"), b.sessionId);
    assert.equal((await sessionRow(a.sessionId)).revoke_reason, "logout");
    assert.ok((await sessionRow(b.sessionId)).revoke_reason);
    assert.equal((await sessionRow(c.sessionId)).revoke_reason, null, "another sign-in of the same person is untouched");
    assert.equal(await sessions.revoke({}, "logout"), null);
  });

  it("logout still works after the access token has expired (via the refresh token)", async () => {
    const out = await signIn();
    await ageSession(out.sessionId, (s) => ({ ...s, access_expires_at: new Date(Date.now() - 1000).toISOString() }));
    assert.equal(await sessions.revoke({ refreshToken: out.refresh.token }, "logout"), out.sessionId);
    assert.equal((await sessions.refresh(out.refresh.token)).status, "expired");
  });
});

describe("sessions from before this change (one long-lived token)", () => {
  it("upgradeLegacy always returns invalid: legacy sessions are not supported in the five-table schema", async () => {
    const legacyHash = createHmac("sha256", SECRET).update("session-token-v1:L").digest("hex");
    assert.equal((await sessions.upgradeLegacy(legacyHash)).status, "invalid");
  });
});

describe("housekeeping", () => {
  it("deletes sessions a day after their absolute expiry, and keeps live ones", async () => {
    const dead = await signIn();
    const live = await signIn();
    await ageSession(dead.sessionId, (s) => ({ ...s, expires_at: new Date(Date.now() - 2 * 86400000).toISOString() }));
    await sessions.purgeExpired();
    assert.equal(await sessionRow(dead.sessionId), undefined);
    assert.ok(await sessionRow(live.sessionId));
  });
});

describe("policy", () => {
  it("refuses a policy where the access token outlives the inactivity limit, or the inactivity limit the absolute one", () => {
    for (const bad of [{ ...POLICY, accessTtlSeconds: 4 * 86400 }, { ...POLICY, idleTimeoutSeconds: 8 * 86400 }, { ...POLICY, accessTtlSeconds: 0 }]) assert.throws(() => make(bad), /policy/i);
  });
});
