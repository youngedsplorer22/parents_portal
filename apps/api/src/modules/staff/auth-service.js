import { withTransaction } from "../../db/transaction.js";
import { refreshRaceError } from "../auth/errors.js";
import { createTokenSessions } from "../sessions/token-sessions.js";
import { createLoginThrottle } from "../auth/login-throttle.js";
import { createPasswordHasher } from "../auth/password.js";
import { normalizeEmail } from "../email-otp/validation.js";
import { recordAudit } from "./audit.js";
import { staffInvalidCredentialsError, staffUnauthenticatedError } from "./errors.js";

/**
 * Staff sign-in and sessions. Identity and sessions are stored in login_details
 * (five-table schema). The staff_users table is no longer read or written here;
 * all staff accounts were migrated by 026_data_migration.sql.
 *
 * Sessions use JSONB storage in login_details.sessions; domain-separated from
 * parent sessions so a staff token is never accepted as a parent token.
 */
const STAFF_LOGIN_PURPOSE = "staff_login";

export function createStaffAuthService({ db, config, gate, logger = console, passwords = createPasswordHasher({ cost: config.scryptCost, gate }), emailOtp = null }) {
  const sessions = createTokenSessions({
    db,
    secret: config.hmacSecret,
    domain: "staff-session-token-v1",
    sessions: "staff_sessions",
    refreshTokens: "staff_refresh_tokens",
    owner: "staff_id",
    policy: {
      accessTtlSeconds: config.accessTtlSeconds,
      idleTimeoutSeconds: config.idleTimeoutSeconds,
      absoluteTtlSeconds: config.sessionTtlSeconds,
      reuseGraceSeconds: config.reuseGraceSeconds,
    },
  });
  const throttle = createLoginThrottle({
    db,
    config: config.login,
    name: "stafflogin",
    lockedMessage: "Too many sign-in attempts. Please wait a while and try again.",
  });

  const activeStaff = async (id) =>
    (await db.query(
      "SELECT id, email_normalized, first_name, last_name, role FROM login_details WHERE id = $1 AND disabled_at IS NULL AND role NOT IN ('parent', 'system')",
      [id],
    )).rows[0] ?? null;

  async function login({ email, password, ip }) {
    const ticket = passwords.reserve();
    let staff;
    try {
      await throttle.begin({ email, ip });
      const { rows } = await db.query(
        "SELECT id, email_normalized, first_name, last_name, role, password_hash, disabled_at FROM login_details WHERE email_normalized = $1 AND role NOT IN ('parent', 'system')",
        [email],
      );
      staff = rows[0];
      const ok =
        staff && !staff.disabled_at && staff.role === "sales" && staff.password_hash
          ? await passwords.verify(password, staff.password_hash, { ticket })
          : await passwords.verifyDecoy(password, { ticket });
      if (!ok) throw staffInvalidCredentialsError();
    } finally {
      ticket.release();
    }

    return withTransaction(db, async (client) => {
      await throttle.clearIn(client, email);
      const session = await sessions.createIn(client, staff.id);
      await recordAudit(client, { id: staff.id, email: staff.email_normalized }, "staff.login", "staff", staff.id, {});
      return { session, staff: publicStaff(staff) };
    });
  }

  async function sendLoginOtp({ email, ip }) {
    email = normalizeEmail(email);
    const { rows } = await db.query(
      "SELECT id FROM login_details WHERE email_normalized = $1 AND role = 'sales' AND disabled_at IS NULL",
      [email],
    );
    if (rows[0] && emailOtp) {
      return emailOtp.send({ email, purpose: STAFF_LOGIN_PURPOSE, ip });
    }
    return { expiresInSeconds: config.otpTtlSeconds ?? 300, resendAvailableInSeconds: config.resendCooldownSeconds ?? 30, delivery: "none", alreadySent: false };
  }

  async function loginWithOtp({ email, code }) {
    email = normalizeEmail(email);
    const { verificationToken } = await emailOtp.verify({ email, purpose: STAFF_LOGIN_PURPOSE, code });
    return withTransaction(db, async (client) => {
      const consumed = await emailOtp.consumeVerificationTokenIn(client, { email, purpose: STAFF_LOGIN_PURPOSE, token: verificationToken });
      if (!consumed) throw staffInvalidCredentialsError();
      const { rows } = await client.query(
        "SELECT id, email_normalized, first_name, last_name, role, disabled_at FROM login_details WHERE email_normalized = $1 AND role NOT IN ('parent', 'system')",
        [email],
      );
      const staff = rows[0];
      if (!staff || staff.disabled_at || staff.role !== "sales") throw staffInvalidCredentialsError();
      const session = await sessions.createIn(client, staff.id);
      await recordAudit(client, { id: staff.id, email: staff.email_normalized }, "staff.login", "staff", staff.id, { method: "otp" });
      return { session, staff: publicStaff(staff) };
    });
  }

  async function authenticate(accessToken) {
    const found = await sessions.sessionForAccess(db, accessToken);
    if (!found) return null;
    const row = await activeStaff(found.ownerId);
    return row ? { ...publicStaff(row), sessionId: found.sessionId } : null;
  }

  async function refreshSession({ refresh, legacy }) {
    const r = refresh ? await sessions.refresh(refresh) : legacy ? await sessions.upgradeLegacy(sessions.legacyHashOf(legacy)) : { status: "invalid" };
    if (r.status === "race") throw refreshRaceError();
    if (r.status === "reused") {
      logger.error("[staff] a staff refresh token was reused; that sign-in was ended (possible token theft).");
      const row = (await db.query("SELECT id, email_normalized FROM login_details WHERE id = $1", [r.ownerId])).rows[0];
      if (row) await recordAudit(db, { id: row.id, email: row.email_normalized }, "staff.session_reuse", "staff", row.id, { reason: "refresh_reuse" });
      throw staffUnauthenticatedError();
    }
    if (r.status !== "ok") throw staffUnauthenticatedError();
    const row = await activeStaff(r.ownerId);
    if (!row) {
      await sessions.revoke({ accessToken: r.access.token }, "deactivated");
      throw staffUnauthenticatedError();
    }
    return { session: { sessionId: r.sessionId, access: r.access, refresh: r.refresh }, staff: publicStaff(row) };
  }

  async function logout({ access, refresh, legacy } = {}, staff) {
    const id = await sessions.revoke({ accessToken: access, refreshToken: refresh, legacyHash: sessions.legacyHashOf(legacy) }, "logout");
    if (id && staff) await recordAudit(db, staff, "staff.logout", "staff", staff.id, {});
  }

  const purgeExpired = async () => {
    await sessions.purgeExpired();
    await throttle.purgeOld();
  };

  return { login, sendLoginOtp, loginWithOtp, authenticate, refreshSession, logout, purgeExpired, passwords, policy: sessions.policy };
}

function publicStaff(row) {
  return { id: row.id, email: row.email_normalized, name: `${row.first_name} ${row.last_name}`.trim(), role: row.role };
}
