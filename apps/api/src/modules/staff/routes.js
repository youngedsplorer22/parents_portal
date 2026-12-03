import express from "express";
import { isIP } from "node:net";
import { z } from "zod";
import { emailSchema, parseBody } from "../email-otp/validation.js";
import { staffCookies } from "./cookie.js";
import { AppError } from "../email-otp/errors.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { jsonOnly } from "../auth/routes.js";
import { requireStaff } from "./middleware.js";

const emailOnlySchema = z.strictObject({ email: emailSchema });
const verifySchema = z.strictObject({ email: emailSchema, code: z.string().regex(/^\d{6}$/, "Enter the 6-digit code.") });
const clientIp = (req) => (req.ip && isIP(req.ip) ? req.ip : null);
export const staffBody = (s) => ({ email: s.email, name: s.name, role: s.role });

/** Mounted at /api/admin/auth. Code sign-in is open; session and logout need a STAFF session. */
export function createStaffAuthRouter({ service, config }) {
  const router = express.Router();
  const secure = config.cookieSecure;
  const refreshLimiter = createRateLimiter(config.refreshLimit ?? { windowMs: 10 * 60_000, max: 300 });
  const limitRefresh = (req, res, next) => {
    const r = refreshLimiter.hit(clientIp(req) ?? "unknown");
    return r.ok ? next() : next(new AppError(429, "RATE_LIMITED", "Too many requests. Please wait a moment.", { retryAfterSeconds: r.retryAfterSeconds }));
  };

  // Sales sign in with an emailed one-time code only. There is no password: not at sign-in, not to set, not to reset.
  router.post("/otp/send", async (req, res) => {
    const { email } = parseBody(emailOnlySchema, req.body);
    res.json(await service.sendLoginOtp({ email, ip: clientIp(req) }));
  });
  router.post("/otp/resend", async (req, res) => {
    const { email } = parseBody(emailOnlySchema, req.body);
    res.json(await service.resendLoginOtp({ email, ip: clientIp(req) }));
  });
  router.post("/otp/login", async (req, res) => {
    const { email, code } = parseBody(verifySchema, req.body);
    const { session, staff } = await service.loginWithOtp({ email, code });
    res.set("Set-Cookie", staffCookies.issue(session, { secure }));
    res.json({ authenticated: true, staff: staffBody(staff) });
  });

  router.get("/session", requireStaff(service, { sessionCheck: true }), (req, res) => {
    res.json({ authenticated: true, staff: staffBody(req.staff) });
  });

  // Renews the staff sign-in with the refresh cookie (sent only to /api/admin/auth). JSON POST only; see auth/routes.js.
  router.post("/refresh", limitRefresh, jsonOnly, async (req, res) => {
    try {
      const { session, staff } = await service.refreshSession(staffCookies.read(req.headers.cookie));
      res.set("Set-Cookie", staffCookies.issue(session, { secure }));
      res.json({ authenticated: true, staff: staffBody(staff) });
    } catch (err) {
      if (err?.status === 401) res.set("Set-Cookie", staffCookies.clear({ secure }));
      throw err;
    }
  });

  // Works with an expired access token too: the refresh cookie (path /api/admin/auth) identifies the sign-in.
  router.post("/logout", async (req, res) => {
    const cookies = staffCookies.read(req.headers.cookie);
    await service.logout(cookies, cookies.access ? await service.authenticate(cookies.access) : null);
    res.set("Set-Cookie", staffCookies.clear({ secure }));
    res.json({ authenticated: false });
  });

  return router;
}
