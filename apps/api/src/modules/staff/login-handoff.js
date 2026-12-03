import express from "express";
import { isIP } from "node:net";
import { sendSchema, verifySchema } from "../email-otp/validation.js";
import { staffCookies } from "./cookie.js";
import { staffBody } from "./routes.js";

const STAFF_LOGIN_PURPOSE = "staff_login";
const clientIp = (req) => (req.ip && isIP(req.ip) ? req.ip : null);

/**
 * One common login page for parents and Sales. Its "Send OTP" step calls the generic email-code routes with purpose "login".
 * This router sits in front of them and takes over ONLY when the address is a registered, active Sales account; every other
 * request (every parent, every unknown or disabled address, every other purpose) falls straight through to the unchanged
 * parent flow. The role comes from the database, never from the request.
 *
 *   send, resend  a Sales address gets its Sales code (purpose "staff_login") with the same limits, the same awaited email
 *                 delivery and the same answer as a parent's code, so the response gives nothing away.
 *   verify        a right code signs the Sales account in (the same service and audit as /api/admin/auth/otp/login) and the
 *                 answer says role "sales" so the page can open the Sales dashboard. A wrong or expired code gives the same
 *                 error a parent gets. A Sales address is never issued a parent verification token or a parent session.
 */
export function createSalesLoginHandoff({ db, emailOtp, service, config }) {
  const router = express.Router();
  const secure = config.cookieSecure;
  // Same size limit as the generic OTP router; it skips a body that was already read.
  router.use(express.json({ limit: "2kb", inflate: false }));

  const isActiveSales = async (email) =>
    (await db.query("SELECT 1 FROM login_details WHERE email_normalized = $1 AND role = 'sales' AND disabled_at IS NULL", [email])).rowCount > 0;

  // `schema` decides whether this is a request we may own at all; anything else (including a malformed body, which the
  // generic router answers with its usual validation error) is passed on untouched.
  const takeOver = (schema, handle) => async (req, res, next) => {
    const parsed = schema.safeParse(req.body);
    if (!parsed.success || parsed.data.purpose !== "login" || !(await isActiveSales(parsed.data.email))) return next();
    res.set("Cache-Control", "no-store");
    return handle(parsed.data, req, res);
  };

  router.post("/send", takeOver(sendSchema, async ({ email }, req, res) => {
    res.json(await emailOtp.send({ email, purpose: STAFF_LOGIN_PURPOSE, ip: clientIp(req), delivery: "await" }));
  }));
  router.post("/resend", takeOver(sendSchema, async ({ email }, req, res) => {
    res.json(await emailOtp.resend({ email, purpose: STAFF_LOGIN_PURPOSE, ip: clientIp(req), delivery: "await" }));
  }));
  router.post("/verify", takeOver(verifySchema, async ({ email, code }, req, res) => {
    const { session, staff } = await service.loginWithOtp({ email, code });
    res.set("Set-Cookie", staffCookies.issue(session, { secure }));
    res.json({ verified: true, authenticated: true, role: staff.role, staff: staffBody(staff) });
  }));

  return router;
}
