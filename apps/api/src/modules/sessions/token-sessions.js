import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { withTransaction } from "../../db/transaction.js";

/**
 * Sign-ins stored as a JSONB array in login_details.sessions (five-table schema).
 *
 * Each session object in the array:
 *   {id, access_token_hash, access_expires_at, idle_expires_at,
 *    expires_at, revoke_reason, created_at,
 *    refresh_tokens: [{id, hash, expires_at, used_at}]}
 *
 * GIN index on login_details.sessions supports:
 *   WHERE sessions @> '[{"access_token_hash":"<hex>"}]'
 *   WHERE sessions @> '[{"refresh_tokens":[{"token_hash":"<hex>"}]}]'
 *
 * Both parent (domain "session-token-v1") and staff (domain "staff-session-token-v1")
 * sessions are stored in login_details.sessions. HMAC domain-separation ensures a
 * token from one domain is never accepted in the other.
 *
 * Session lifecycle:
 *   access token   ~15 min; replaced on every refresh.
 *   refresh token  one use only; expires at the inactivity deadline.
 *   sign-in        ends at the absolute limit or on explicit revocation.
 *
 * Replay: a spent refresh token re-presented outside the grace window revokes the
 * whole sign-in; inside the grace window it returns "race" and issues nothing.
 */

const KNOWN = {
  auth_sessions: { refresh: "auth_refresh_tokens", owner: "registration_id" },
  staff_sessions: { refresh: "staff_refresh_tokens", owner: "staff_id" },
};
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;
const newToken = () => randomBytes(32).toString("base64url");
const okToken = (t) => typeof t === "string" && TOKEN_SHAPE.test(t);

function checkPolicy(p) {
  const n = (v) => Number.isInteger(v) && v > 0;
  if (!n(p.accessTtlSeconds) || !n(p.idleTimeoutSeconds) || !n(p.absoluteTtlSeconds) || !Number.isInteger(p.reuseGraceSeconds) || p.reuseGraceSeconds < 0) {
    throw new Error("session policy: every lifetime must be a positive whole number of seconds");
  }
  if (p.accessTtlSeconds > p.idleTimeoutSeconds || p.idleTimeoutSeconds > p.absoluteTtlSeconds) {
    throw new Error("session policy: access token <= inactivity limit <= absolute limit");
  }
}

export function createTokenSessions({ db, secret, domain, sessions, refreshTokens, owner, policy }) {
  const t = KNOWN[sessions];
  if (!t || t.refresh !== refreshTokens || t.owner !== owner) throw new Error("unknown session tables");
  checkPolicy(policy);

  const hash = (kind, token) => createHmac("sha256", secret).update(`${domain}:${kind}:${token}`).digest("hex");
  const legacyHashOf = (token) => (okToken(token) ? createHmac("sha256", secret).update(`${domain}:${token}`).digest("hex") : null);

  function tokenPair(nowMs, absExpMs) {
    const access = newToken();
    const refresh = newToken();
    const accessHash = hash("access", access);
    const refreshHash = hash("refresh", refresh);
    const accessExpMs = Math.min(nowMs + policy.accessTtlSeconds * 1000, absExpMs);
    const idleExpMs = Math.min(nowMs + policy.idleTimeoutSeconds * 1000, absExpMs);
    const left = (ms, cap) => Math.max(1, Math.min(cap, Math.ceil((ms - nowMs) / 1000)));
    return {
      accessHash, refreshHash,
      access: { token: access, maxAgeSeconds: left(accessExpMs, policy.accessTtlSeconds) },
      refresh: { token: refresh, maxAgeSeconds: left(idleExpMs, policy.idleTimeoutSeconds) },
      accessExpiresAt: new Date(accessExpMs).toISOString(),
      idleExpiresAt: new Date(idleExpMs).toISOString(),
      refreshExpiresAt: new Date(idleExpMs).toISOString(),
    };
  }

  async function createIn(q, loginId) {
    const { rows: timeRows } = await q.query("SELECT clock_timestamp() AS now");
    const now = new Date(timeRows[0].now);
    const nowMs = now.getTime();
    const absExpMs = nowMs + policy.absoluteTtlSeconds * 1000;
    const tokens = tokenPair(nowMs, absExpMs);
    const sessionId = randomUUID();

    const sessionObj = {
      id: sessionId,
      access_token_hash: tokens.accessHash,
      access_expires_at: tokens.accessExpiresAt,
      idle_expires_at: tokens.idleExpiresAt,
      expires_at: new Date(absExpMs).toISOString(),
      revoke_reason: null,
      created_at: now.toISOString(),
      refresh_tokens: [{ id: randomUUID(), token_hash: tokens.refreshHash, expires_at: tokens.refreshExpiresAt, used_at: null }],
    };

    await q.query(
      "UPDATE login_details SET sessions = sessions || $2::jsonb, updated_at = clock_timestamp() WHERE id = $1",
      [loginId, JSON.stringify([sessionObj])],
    );
    return { sessionId, access: tokens.access, refresh: tokens.refresh };
  }

  async function sessionForAccess(q, token) {
    if (!okToken(token)) return null;
    const accessHash = hash("access", token);
    const { rows } = await q.query(
      "SELECT id, sessions FROM login_details WHERE sessions @> jsonb_build_array(jsonb_build_object('access_token_hash', $1::text)) AND disabled_at IS NULL",
      [accessHash],
    );
    if (!rows[0]) return null;
    const now = Date.now();
    const session = rows[0].sessions.find(
      (s) => s.access_token_hash === accessHash && !s.revoke_reason && new Date(s.access_expires_at).getTime() > now && new Date(s.expires_at).getTime() > now,
    );
    return session ? { sessionId: session.id, ownerId: rows[0].id } : null;
  }

  async function refresh(token) {
    if (!okToken(token)) return { status: "invalid" };
    const refreshHash = hash("refresh", token);
    return withTransaction(db, async (q) => {
      const { rows } = await q.query(
        "SELECT id, sessions FROM login_details WHERE sessions @> jsonb_build_array(jsonb_build_object('refresh_tokens', jsonb_build_array(jsonb_build_object('token_hash', $1::text)))) AND disabled_at IS NULL FOR UPDATE",
        [refreshHash],
      );
      if (!rows[0]) return { status: "invalid" };

      const loginId = rows[0].id;
      const allSessions = rows[0].sessions;
      let si = -1, ri = -1;
      for (let i = 0; i < allSessions.length && si < 0; i++) {
        const idx = (allSessions[i].refresh_tokens ?? []).findIndex((rt) => rt.token_hash === refreshHash);
        if (idx >= 0) { si = i; ri = idx; }
      }
      if (si < 0) return { status: "invalid" };

      const session = allSessions[si];
      const rt = session.refresh_tokens[ri];
      const now = Date.now();

      if (session.revoke_reason) return { status: "expired" };
      if (new Date(session.expires_at).getTime() <= now) return { status: "expired" };
      if (new Date(rt.expires_at).getTime() <= now) return { status: "expired" };

      if (rt.used_at !== null) {
        const usedMs = new Date(rt.used_at).getTime();
        if (now - usedMs <= policy.reuseGraceSeconds * 1000) return { status: "race" };
        const revoked = allSessions.map((s) => ({ ...s, revoke_reason: s.revoke_reason ?? "refresh_reuse" }));
        await q.query("UPDATE login_details SET sessions = $2, updated_at = clock_timestamp() WHERE id = $1", [loginId, JSON.stringify(revoked)]);
        return { status: "reused", sessionId: session.id, ownerId: loginId };
      }

      const tokens = tokenPair(now, new Date(session.expires_at).getTime());
      const updatedSession = {
        ...session,
        access_token_hash: tokens.accessHash,
        access_expires_at: tokens.accessExpiresAt,
        idle_expires_at: tokens.idleExpiresAt,
        refresh_tokens: [
          ...session.refresh_tokens.map((x, i) => (i === ri ? { ...x, used_at: new Date(now).toISOString() } : x)),
          { id: randomUUID(), token_hash: tokens.refreshHash, expires_at: tokens.refreshExpiresAt, used_at: null },
        ],
      };
      const updatedSessions = allSessions.map((s, i) => (i === si ? updatedSession : s));
      await q.query("UPDATE login_details SET sessions = $2, updated_at = clock_timestamp() WHERE id = $1", [loginId, JSON.stringify(updatedSessions)]);
      return { status: "ok", sessionId: session.id, ownerId: loginId, access: tokens.access, refresh: tokens.refresh };
    });
  }

  async function upgradeLegacy(_legacyHash) {
    return { status: "invalid" };
  }

  async function revoke({ accessToken, refreshToken, legacyHash } = {}, reason = "logout") {
    if (okToken(accessToken)) return revokeByAccessHash(hash("access", accessToken), reason);
    if (okToken(refreshToken)) return revokeByRefreshHash(hash("refresh", refreshToken), reason);
    return null;
  }

  async function revokeByAccessHash(hashValue, reason) {
    return withTransaction(db, async (q) => {
      const { rows } = await q.query(
        "SELECT id, sessions FROM login_details WHERE sessions @> jsonb_build_array(jsonb_build_object('access_token_hash', $1::text)) FOR UPDATE",
        [hashValue],
      );
      if (!rows[0]) return null;
      let found = null;
      const updated = rows[0].sessions.map((s) => {
        if (s.access_token_hash === hashValue && !s.revoke_reason) { found = s.id; return { ...s, revoke_reason: reason }; }
        return s;
      });
      if (!found) return null;
      await q.query("UPDATE login_details SET sessions = $2, updated_at = clock_timestamp() WHERE id = $1", [rows[0].id, JSON.stringify(updated)]);
      return found;
    });
  }

  async function revokeByRefreshHash(refreshHash, reason) {
    return withTransaction(db, async (q) => {
      const { rows } = await q.query(
        "SELECT id, sessions FROM login_details WHERE sessions @> jsonb_build_array(jsonb_build_object('refresh_tokens', jsonb_build_array(jsonb_build_object('token_hash', $1::text)))) FOR UPDATE",
        [refreshHash],
      );
      if (!rows[0]) return null;
      let found = null;
      const updated = rows[0].sessions.map((s) => {
        if ((s.refresh_tokens ?? []).some((rt) => rt.token_hash === refreshHash) && !s.revoke_reason) { found = s.id; return { ...s, revoke_reason: reason }; }
        return s;
      });
      if (!found) return null;
      await q.query("UPDATE login_details SET sessions = $2, updated_at = clock_timestamp() WHERE id = $1", [rows[0].id, JSON.stringify(updated)]);
      return found;
    });
  }

  /** Revoke all active sessions for a login_details row (password reset, deactivation). */
  async function revokeAllFor(loginId, reason) {
    await db.query(
      `UPDATE login_details
         SET sessions = (
           SELECT COALESCE(jsonb_agg(CASE WHEN s->>'revoke_reason' IS NULL THEN s || jsonb_build_object('revoke_reason', $2::text) ELSE s END), '[]'::jsonb)
           FROM jsonb_array_elements(sessions) s
         ), updated_at = clock_timestamp()
       WHERE id = $1`,
      [loginId, reason],
    );
  }

  const purgeExpired = () =>
    db.query(
      `UPDATE login_details
         SET sessions = (SELECT COALESCE(jsonb_agg(s), '[]'::jsonb) FROM jsonb_array_elements(sessions) s WHERE (s->>'expires_at')::timestamptz > now() - interval '1 day'),
             updated_at = clock_timestamp()
       WHERE sessions != '[]'::jsonb
         AND EXISTS (SELECT 1 FROM jsonb_array_elements(sessions) s WHERE (s->>'expires_at')::timestamptz <= now() - interval '1 day')`,
    );

  return { policy, createIn, sessionForAccess, refresh, upgradeLegacy, revoke, revokeAllFor, purgeExpired, legacyHashOf };
}
