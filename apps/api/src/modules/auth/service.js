import { withTransaction } from "../../db/transaction.js";
import { createTokenSessions } from "../sessions/token-sessions.js";
import { accountNotFoundError, invalidCredentialsError, registrationRequiredError, refreshRaceError, unauthenticatedError, verificationRequiredError } from "./errors.js";
import { createLoginThrottle } from "./login-throttle.js";
import { createPasswordHasher } from "./password.js";

const PURPOSE = "login";
const displayRole = (r) => ({ student: "Student", teacher: "Teacher", team_leader: "Team Leader" }[r] ?? r);

/**
 * Parent sign-ins. Identity and sessions are stored in login_details (five-table schema).
 * Sessions use JSONB storage in login_details.sessions; see sessions/token-sessions.js.
 *
 * Legacy tables (parent_registrations, auth_sessions, auth_refresh_tokens) are no longer
 * read or written here. All data was migrated by 026_data_migration.sql.
 */
export function createAuthService({ db, emailOtp, config, gate, logger = console, passwords = createPasswordHasher({ cost: config.scryptCost, gate }) }) {
  const throttle = createLoginThrottle({ db, config: config.passwordLogin });
  const engine = (domain) =>
    createTokenSessions({
      db,
      secret: config.hmacSecret,
      domain,
      sessions: "auth_sessions",
      refreshTokens: "auth_refresh_tokens",
      owner: "registration_id",
      policy: {
        accessTtlSeconds: config.accessTtlSeconds,
        idleTimeoutSeconds: config.idleTimeoutSeconds,
        absoluteTtlSeconds: config.sessionTtlSeconds,
        reuseGraceSeconds: config.reuseGraceSeconds,
      },
    });
  const sessions = engine("session-token-v1");
  const mobileSessions = engine("mobile-session-token-v1");

  const createSessionIn = (q, loginId) => sessions.createIn(q, loginId);

  const userOf = async (loginId) => {
    const { rows } = await db.query(
      `SELECT ld.id, ld.email_normalized AS email, ld.first_name, ld.last_name,
              COALESCE(
                (SELECT od.participant_role FROM onboarding_details od WHERE od.login_id = ld.id ORDER BY od.registered_at DESC NULLS LAST LIMIT 1),
                ld.participant_role,
                'student'
              ) AS role
         FROM login_details ld
        WHERE ld.id = $1 AND ld.disabled_at IS NULL AND ld.role = 'parent'`,
      [loginId],
    );
    const u = rows[0];
    if (!u) return null;
    return { registrationId: u.id, email: u.email, firstName: u.first_name, lastName: u.last_name, role: displayRole(u.role) };
  };

  async function authenticate(accessToken, { mobile = false } = {}) {
    const found = await (mobile ? mobileSessions : sessions).sessionForAccess(db, accessToken);
    if (!found) return null;
    const user = await userOf(found.ownerId);
    return user ? { ...user, sessionId: found.sessionId } : null;
  }

  async function refreshSession({ refresh, legacy, mobile = false }) {
    const r = refresh
      ? await (mobile ? mobileSessions : sessions).refresh(refresh)
      : legacy && !mobile ? await sessions.upgradeLegacy(sessions.legacyHashOf(legacy)) : { status: "invalid" };
    if (r.status === "race") throw refreshRaceError();
    if (r.status === "reused") {
      logger.error(`[auth] a refresh token was reused; that ${mobile ? "mobile app" : "parent"} sign-in was ended (possible token theft).`);
      throw unauthenticatedError();
    }
    if (r.status !== "ok") throw unauthenticatedError();
    const user = await userOf(r.ownerId);
    if (!user) throw unauthenticatedError();
    return { session: { sessionId: r.sessionId, access: r.access, refresh: r.refresh }, user };
  }

  /**
   * On a public portal (its secret proves which template it is), a sign-in must belong to someone registered for the trip bound to
   * that portal and still active. The one exception is a sign-in that comes from that same trip's own registration link: the
   * account then continues into that trip's enrolment. With no proven portal (tests, tools) nothing changes.
   */
  async function assertRegisteredForPortal(q, loginId, portal, publicTrip) {
    if (!portal) return;
    if (publicTrip) {
      const { rows } = await q.query(
        `SELECT 1 FROM school_details WHERE school_key = $1 AND branch_key = $2 AND trip_key = $3
            AND is_deployed = true AND status = 'active' AND template_key = $4`,
        [publicTrip.school, publicTrip.branch, publicTrip.trip, portal],
      );
      if (rows[0]) return;
    }
    const { rows } = await q.query(
      `SELECT 1 FROM onboarding_details od
         JOIN school_details sd ON sd.school_key = od.school_key AND sd.branch_key = od.branch_key AND sd.trip_key = od.trip_key
        WHERE od.login_id = $1 AND sd.is_deployed = true AND sd.status = 'active' AND sd.template_key = $2
        LIMIT 1`,
      [loginId, portal],
    );
    if (!rows[0]) throw registrationRequiredError();
  }

  async function login({ email, verificationToken, portal = null, publicTrip }) {
    return withTransaction(db, async (client) => {
      const token = await emailOtp.consumeVerificationTokenIn(client, { email, purpose: PURPOSE, token: verificationToken });
      if (!token) throw verificationRequiredError();

      const { rows } = await client.query(
        `SELECT ld.id, ld.first_name, ld.last_name,
                COALESCE(
                  (SELECT od.participant_role FROM onboarding_details od WHERE od.login_id = ld.id ORDER BY od.registered_at DESC NULLS LAST LIMIT 1),
                  ld.participant_role,
                  'student'
                ) AS role
           FROM login_details ld
          WHERE ld.email_normalized = $1 AND ld.disabled_at IS NULL AND ld.role = 'parent'
            AND ld.email_verified_at IS NOT NULL`,
        [email],
      );
      if (!rows[0]) throw accountNotFoundError();
      await assertRegisteredForPortal(client, rows[0].id, portal, publicTrip);
      const session = await createSessionIn(client, rows[0].id);
      return {
        session,
        user: { email, firstName: rows[0].first_name, lastName: rows[0].last_name, role: displayRole(rows[0].role) },
      };
    });
  }

  async function passwordLogin({ email, password, ip, mobile = false, portal = null, publicTrip }) {
    const ticket = passwords.reserve();
    let account;
    try {
      await throttle.begin({ email, ip });
      const { rows } = await db.query(
        `SELECT ld.id, ld.first_name, ld.last_name, ld.password_hash,
                COALESCE(
                  (SELECT od.participant_role FROM onboarding_details od WHERE od.login_id = ld.id ORDER BY od.registered_at DESC NULLS LAST LIMIT 1),
                  ld.participant_role,
                  'student'
                ) AS role
           FROM login_details ld
          WHERE ld.email_normalized = $1 AND ld.disabled_at IS NULL AND ld.role = 'parent'
            AND ld.email_verified_at IS NOT NULL`,
        [email],
      );
      account = rows[0];
      const ok = account?.password_hash
        ? await passwords.verify(password, account.password_hash, { ticket })
        : await passwords.verifyDecoy(password, { ticket });
      if (!ok) throw invalidCredentialsError();
    } finally {
      ticket.release();
    }

    return withTransaction(db, async (client) => {
      await assertRegisteredForPortal(client, account.id, portal, publicTrip);
      await throttle.clearIn(client, email);
      const session = await (mobile ? mobileSessions : sessions).createIn(client, account.id);
      return { session, user: { email, firstName: account.first_name, lastName: account.last_name, role: displayRole(account.role) } };
    });
  }

  async function logout({ access, refresh, legacy, mobile = false } = {}) {
    if (mobile) return void (await mobileSessions.revoke({ accessToken: access, refreshToken: refresh }, "logout"));
    await sessions.revoke({ accessToken: access, refreshToken: refresh, legacyHash: sessions.legacyHashOf(legacy) }, "logout");
  }

  const purgeExpired = async () => {
    await sessions.purgeExpired();
    await throttle.purgeOld();
    await emailOtp.purgeAbandonedStubs();
  };

  return { createSessionIn, authenticate, refreshSession, login, passwordLogin, logout, purgeExpired, passwords, policy: sessions.policy };
}
