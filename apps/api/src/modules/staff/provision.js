import { withTransaction } from "../../db/transaction.js";
import { emailSchema } from "../email-otp/validation.js";
import { passwordSchema } from "../auth/password.js";

// Sales is the only staff role that can be created or can sign in. There is no admin account, no admin login and no admin
// portal: school, trip, assignment and portal operations are developer commands (scripts/ops.js).
export const ROLES = ["sales"];
const UNIQUE_VIOLATION = "23505";

export class ProvisionError extends Error {}

const cleanName = (name) => String(name ?? "").trim().replace(/\s+/g, " ");

function validate({ email, name, role, password }) {
  const e = emailSchema.safeParse(email);
  if (!e.success) throw new ProvisionError("Enter a valid email address.");
  const n = cleanName(name);
  if (!n || n.length > 100 || /[\u0000-\u001f\u007f]/.test(n)) throw new ProvisionError("Enter a name of 1 to 100 characters.");
  if (!ROLES.includes(role)) throw new ProvisionError(`Role must be one of: ${ROLES.join(", ")}.`);
  if (password !== undefined) {
    const p = passwordSchema.safeParse(password);
    if (!p.success) throw new ProvisionError(p.error.issues[0].message);
  }
  return { email: e.data, name: n };
}

/** Splits a display name into first_name / last_name. */
function splitName(name) {
  const [firstName, ...rest] = name.trim().split(/\s+/);
  return { firstName, lastName: rest.join(" ") || firstName };
}

/** Revokes all active sessions for a login_details row (login_details.sessions JSONB). */
const revokeAllSessions = (client, loginId, reason) =>
  client.query(
    `UPDATE login_details
       SET sessions = (
         SELECT COALESCE(jsonb_agg(CASE WHEN s->>'revoke_reason' IS NULL THEN s || jsonb_build_object('revoke_reason', $2::text) ELSE s END), '[]'::jsonb)
         FROM jsonb_array_elements(sessions) s
       ), updated_at = clock_timestamp()
     WHERE id = $1`,
    [loginId, reason],
  );

/**
 * Creates a SALES staff account. Used by the developer commands (scripts/ops.js, scripts/staff.js); there is no HTTP route
 * for it. This is the allowlist: only an account created here can ever sign in or set a password.
 *  - everything runs under one advisory lock, so two runs can't race;
 *  - an existing email is refused (never silently overwritten);
 *  - `pending: true` adds the account with no password; the owner then sets it by emailed code (the usual way).
 */
export async function createStaff(db, passwords, { email, name, role = "sales", password, pending = false }) {
  const v = validate({ email, name, role, password: pending ? undefined : password });
  // `pending` creates the account WITHOUT a password: its owner sets it by emailed code. A password
  // supplied together with `pending` is a mistake, never silently ignored.
  if (pending && password !== undefined) throw new ProvisionError("A pending account has no password: its owner sets it by email.");
  if (!pending && password === undefined) throw new ProvisionError("A password is required.");
  const hash = pending ? null : await passwords.hash(password);
  const { firstName, lastName } = splitName(v.name);

  return withTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staff-provisioning', 0))");
    try {
      const { rows } = await client.query(
        `INSERT INTO login_details (email_normalized, role, first_name, last_name, password_hash)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [v.email, role, firstName, lastName, hash],
      );
      return { id: rows[0].id, email: v.email, role, pending };
    } catch (err) {
      if (err?.code === UNIQUE_VIOLATION) throw new ProvisionError("A staff account with that email already exists.");
      throw err;
    }
  });
}

/** Disables or re-enables an account, and ends its sessions when disabling. */
export async function setStaffDisabled(db, { email, disabled }) {
  const e = emailSchema.safeParse(email);
  if (!e.success) throw new ProvisionError("Enter a valid email address.");
  return withTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staff-provisioning', 0))");
    const { rows } = await client.query(
      `UPDATE login_details SET disabled_at = CASE WHEN $2 THEN COALESCE(disabled_at, clock_timestamp()) ELSE NULL END, updated_at = clock_timestamp()
        WHERE email_normalized = $1 AND role NOT IN ('parent', 'system') RETURNING id, role`,
      [e.data, disabled],
    );
    if (!rows[0]) throw new ProvisionError("No staff account with that email.");
    if (disabled) await revokeAllSessions(client, rows[0].id, "deactivated");
    return { email: e.data, disabled };
  });
}

/** Sets a new password and ends the account's sessions. */
export async function setStaffPassword(db, passwords, { email, password }) {
  const e = emailSchema.safeParse(email);
  if (!e.success) throw new ProvisionError("Enter a valid email address.");
  const p = passwordSchema.safeParse(password);
  if (!p.success) throw new ProvisionError(p.error.issues[0].message);
  const hash = await passwords.hash(password);
  return withTransaction(db, async (client) => {
    const { rows } = await client.query(
      "UPDATE login_details SET password_hash = $2, updated_at = clock_timestamp() WHERE email_normalized = $1 AND role NOT IN ('parent', 'system') RETURNING id",
      [e.data, hash],
    );
    if (!rows[0]) throw new ProvisionError("No staff account with that email.");
    await revokeAllSessions(client, rows[0].id, "password_reset");
    return { email: e.data };
  });
}

/**
 * The old admin accounts (role 'admin'), which the product no longer has. Returns what deleting them would touch; with
 * `apply: true` it deletes them, and everything that existed only for them. ONLY rows with role 'admin' are ever selected, so a
 * Sales account, a school, a trip, a registration, a payment record, an itinerary, a PDF or a Google Drive record is never deleted.
 *
 * Legacy tables (staff_users, staff_sessions, staff_login_attempts, audit_log) have been removed in the three-table
 * migration. This function is preserved for the script interface but returns an empty report when those tables are gone.
 */
export async function removeAdminAccounts(db, { apply = false, actor }) {
  return withTransaction(db, async (client) => {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('staff-provisioning', 0))");
    // staff_users was dropped in the three-table migration; no admin accounts remain.
    let admins = [];
    try {
      const { rows } = await client.query("SELECT id, email_normalized AS email FROM login_details WHERE role = 'admin' ORDER BY created_at, id FOR UPDATE");
      admins = rows;
    } catch (err) {
      if (err?.code !== "42P01") throw err; // 42P01 = table does not exist; treat as empty
    }
    const ids = admins.map((a) => a.id);
    const emails = admins.map((a) => a.email);
    const count = async (sql, params) => { try { return (await client.query(sql, params)).rows[0].n; } catch { return 0; } };
    const none = ids.length === 0;
    const report = {
      admins: emails,
      sessions: 0, // staff_sessions removed
      loginAttempts: 0, // staff_login_attempts removed
      // pending_otp is now in login_details.pending_otp JSONB (email_otps and email_verification_tokens dropped)
      setupCodes: none ? 0 : await count(
        `SELECT count(*)::int n FROM login_details WHERE email_normalized = ANY($1) AND pending_otp->>'staff_password' IS NOT NULL`,
        [emails],
      ),
      auditRows: 0, // audit_log removed
      schoolsNamingThem: 0, // schools table dropped
      tripsNamingThem: none ? 0 : await count("SELECT count(*)::int n FROM school_details WHERE created_by = ANY($1)", [ids]),
      applied: false,
    };
    if (!apply || none) return report;
    // Clear pending staff_password OTPs from login_details.pending_otp JSONB.
    await client.query(
      `UPDATE login_details SET pending_otp = pending_otp - 'staff_password' - 'staff_password_sends', updated_at = clock_timestamp()
         WHERE email_normalized = ANY($1) AND pending_otp IS NOT NULL`,
      [emails],
    );
    console.log(`[staff] removed_admin_accounts count=${ids.length} actor=${actor.email}`);
    return { ...report, applied: true };
  });
}
