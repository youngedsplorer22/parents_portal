import { AppError } from "../email-otp/errors.js";

const SENTINEL_EMAIL = "_ratelimit_@internal.invalid";
const IP_CAP = 1000;

const retryAfter = (oldest, windowSeconds) =>
  Math.max(1, Math.ceil((new Date(oldest).getTime() + windowSeconds * 1000 - Date.now()) / 1000));

export const tooManyLoginsError = (retryAfterSeconds, message = "Too many sign-in attempts. Please wait a while, or sign in with an email code instead.") =>
  new AppError(429, "RATE_LIMITED", message, { retryAfterSeconds });

/**
 * Option A rate limiting: known accounts use per-row JSONB; unknown emails use IP pool only.
 *
 * Known accounts: attempts stored in login_details.rate_limit_attempts as an array of ISO timestamps.
 *   Advisory lock (per-account) prevents concurrent updates from racing.
 * Unknown emails: attempts counted against IP in sentinel.rate_limit_state.ip (max IP_CAP keys).
 *   Advisory lock on sentinel prevents concurrent IP-pool updates from racing.
 *
 * Both locks are taken in a fixed order (account first, then IP) so two concurrent requests
 * cannot deadlock regardless of which code path they take.
 *
 * Limitations: IP-based limiting only applies to unknown emails, so a distributed attacker
 * rotating across many IPs can still reach each individual account limit (5 attempts per window).
 * Email-code sign-in is unaffected.
 */
export function createLoginThrottle({ db, config, name = "pwlogin", lockedMessage }) {
  const { windowSeconds, maxPerEmail, maxPerIp } = config;

  const acquireLock = (q, kind, value) => q.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`${name}:${kind}:${value}`]);

  function pruneWindow(timestamps, now) {
    const cutoff = new Date(now - windowSeconds * 1000).toISOString();
    return timestamps.filter((t) => t >= cutoff);
  }

  async function begin({ email, ip }) {
    const client = await db.connect();
    try {
      await client.query("BEGIN");

      // Look up the account first, before taking any lock.
      const { rows: accountRows } = await client.query(
        "SELECT id, rate_limit_attempts FROM login_details WHERE email_normalized = $1 AND role != 'system' FOR UPDATE",
        [email],
      );
      const account = accountRows[0] ?? null;

      // Lock order: account first (by id string), then IP. Consistent order prevents deadlocks.
      if (account) {
        await acquireLock(client, "acct", account.id);
      }
      if (ip) {
        await acquireLock(client, "ip", ip);
      }

      const now = Date.now();

      if (account) {
        // Known account: check and update per-account window.
        const raw = account.rate_limit_attempts;
        const prior = Array.isArray(raw) ? raw : [];
        const window = pruneWindow(prior, now);
        if (window.length >= maxPerEmail) {
          throw tooManyLoginsError(retryAfter(window[0], windowSeconds), lockedMessage);
        }
        // Check IP limit from sentinel (if IP provided).
        if (ip) await checkIpInSentinel(client, ip, now);
        // Record this attempt.
        window.push(new Date(now).toISOString());
        await client.query(
          "UPDATE login_details SET rate_limit_attempts = $2::jsonb, updated_at = clock_timestamp() WHERE id = $1",
          [account.id, JSON.stringify(window)],
        );
      } else {
        // Unknown email: IP check only. Fail open if sentinel unreachable.
        if (ip) await checkAndRecordIp(client, ip, now, email);
      }

      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async function checkIpInSentinel(client, ip, now) {
    const { rows } = await client.query(
      "SELECT rate_limit_state FROM login_details WHERE email_normalized = $1 FOR UPDATE",
      [SENTINEL_EMAIL],
    );
    if (!rows[0]) return; // sentinel missing: fail open
    const state = rows[0].rate_limit_state ?? { ip: {} };
    const ipPool = state.ip ?? {};
    const prior = Array.isArray(ipPool[ip]) ? ipPool[ip] : [];
    const window = pruneWindow(prior, now);
    if (window.length >= maxPerIp) {
      throw tooManyLoginsError(retryAfter(window[0], windowSeconds), lockedMessage);
    }
  }

  async function checkAndRecordIp(client, ip, now, email) {
    const { rows } = await client.query(
      "SELECT rate_limit_state FROM login_details WHERE email_normalized = $1 FOR UPDATE",
      [SENTINEL_EMAIL],
    );
    if (!rows[0]) return; // sentinel missing: fail open
    const state = rows[0].rate_limit_state ?? { ip: {} };
    const ipPool = state.ip ?? {};

    // Check raw IP key against maxPerIp (cross-email limit).
    const ipKey = ip;
    const ipPrior = Array.isArray(ipPool[ipKey]) ? ipPool[ipKey] : [];
    const ipWindow = pruneWindow(ipPrior, now);
    if (ipWindow.length >= maxPerIp) {
      throw tooManyLoginsError(retryAfter(ipWindow[0], windowSeconds), lockedMessage);
    }

    // Check composite ip:email key against maxPerEmail (per-email limit for unknown accounts).
    const ipEmailKey = email ? `${ip}:${email}` : null;
    const ipEmailPrior = ipEmailKey && Array.isArray(ipPool[ipEmailKey]) ? ipPool[ipEmailKey] : [];
    const ipEmailWindow = pruneWindow(ipEmailPrior, now);
    if (ipEmailKey && ipEmailWindow.length >= maxPerEmail) {
      throw tooManyLoginsError(retryAfter(ipEmailWindow[0], windowSeconds), lockedMessage);
    }

    // Enforce cap on new keys.
    const totalKeys = Object.keys(ipPool).length;
    const newKeys = (ipPrior.length === 0 ? 1 : 0) + (ipEmailKey && ipEmailPrior.length === 0 ? 1 : 0);
    if (newKeys > 0 && totalKeys + newKeys > IP_CAP) {
      // Capacity reached: fail open.
      return;
    }

    const ts = new Date(now).toISOString();
    ipWindow.push(ts);
    const updated = { ...ipPool, [ipKey]: ipWindow };
    if (ipEmailKey) {
      ipEmailWindow.push(ts);
      updated[ipEmailKey] = ipEmailWindow;
    }
    await client.query(
      "UPDATE login_details SET rate_limit_state = jsonb_set(rate_limit_state, '{ip}', $2::jsonb), updated_at = clock_timestamp() WHERE email_normalized = $1",
      [SENTINEL_EMAIL, JSON.stringify(updated)],
    );
  }

  /** After a successful sign-in, clear the account's attempt window. Runs in caller's transaction. */
  async function clearIn(q, email) {
    await q.query(
      "UPDATE login_details SET rate_limit_attempts = '[]'::jsonb, updated_at = clock_timestamp() WHERE email_normalized = $1",
      [email],
    );
  }

  /** Periodic cleanup: prune expired entries from both per-account and IP-pool storage. */
  async function purgeOld() {
    const cutoff = new Date(Date.now() - windowSeconds * 1000).toISOString();
    // Prune per-account windows that are entirely within the past window.
    await db.query(
      `UPDATE login_details
         SET rate_limit_attempts = (
           SELECT COALESCE(jsonb_agg(ts), 'null'::jsonb)
           FROM jsonb_array_elements_text(rate_limit_attempts) ts
           WHERE ts >= $1
         ), updated_at = clock_timestamp()
       WHERE rate_limit_attempts != 'null'::jsonb
         AND jsonb_typeof(rate_limit_attempts) = 'array'
         AND role != 'system'`,
      [cutoff],
    );
    // Prune expired IP entries from the sentinel.
    await db.query(
      `UPDATE login_details
         SET rate_limit_state = jsonb_set(
           rate_limit_state,
           '{ip}',
           COALESCE((
             SELECT jsonb_object_agg(key, filtered)
             FROM (
               SELECT key,
                      jsonb_agg(ts) FILTER (WHERE ts >= $1) AS filtered
               FROM jsonb_each(rate_limit_state->'ip') AS e(key, arr),
                    jsonb_array_elements_text(arr) AS ts
               GROUP BY key
               HAVING jsonb_agg(ts) FILTER (WHERE ts >= $1) IS NOT NULL
             ) sub
           ), '{}'::jsonb)
         ), updated_at = clock_timestamp()
       WHERE email_normalized = $2`,
      [cutoff, SENTINEL_EMAIL],
    );
  }

  return { begin, clearIn, purgeOld };
}
