import express from "express";
import { z } from "zod";
import { parseBody } from "../email-otp/validation.js";
import { AppError } from "../email-otp/errors.js";
import { createRateLimiter } from "../../middleware/rate-limit.js";
import { CURRENT_DECLARATION, SIGNATURE_MAX, SIGNATURE_MIN } from "../onboarding/declaration.js";

const int32 = z.number().int().min(1).max(2_147_483_647);
// Exactly what the final submission takes, because a verified payment performs that submission. NO amount, currency or trip is
// accepted here: the server decides all three.
const initiateSchema = z.strictObject({
  enrolmentId: z.uuid({ error: "Unknown registration." }),
  version: int32,
  data: z.record(z.string(), z.unknown()).optional(),
  declarationAccepted: z.literal(true, { error: "Please confirm the declaration before paying." }),
  declarationVersion: z.literal(CURRENT_DECLARATION.version, { error: "The declaration has changed. Please reload the page." }),
  signatureName: z
    .string({ error: "Type your full name as your signature." })
    .transform((v) => v.normalize("NFC").trim())
    .pipe(
      z.string().min(SIGNATURE_MIN, "Type your full name as your signature.").max(SIGNATURE_MAX, `Your signature can be at most ${SIGNATURE_MAX} characters.`)
        .regex(/^[^\p{Cc}‪-‮⁦-⁩]+$/u, "Your signature contains characters that aren't allowed."),
    ),
});
const TXNID = /^[A-Z0-9]{8,32}$/;
const txnidOf = (req) => {
  if (!TXNID.test(req.params.txnid)) throw new AppError(400, "INVALID_REQUEST", "That is not a valid transaction id.");
  return req.params.txnid;
};
const DEFAULT_LIMITS = { initiate: { windowMs: 10 * 60_000, max: 20 }, read: { windowMs: 60_000, max: 120 } };

export function createPaymentRouters({ service, requireSession, limits = DEFAULT_LIMITS }) {
  const initiateLimit = createRateLimiter(limits.initiate);
  const readLimit = createRateLimiter(limits.read);
  const limiting = (limiter) => (req, res, next) => {
    const r = limiter.hit(req.auth.registrationId);
    if (!r.ok) throw new AppError(429, "RATE_LIMITED", "Too many requests. Please wait a moment and try again.", { retryAfterSeconds: r.retryAfterSeconds });
    next();
  };
  const base = () => {
    const router = express.Router();
    router.use((req, res, next) => { res.set("Cache-Control", "no-store"); next(); });
    router.use(requireSession); // authenticate before reading any body; req.auth is the only identity
    router.use(express.json({ limit: "64kb", inflate: false }));
    return router;
  };

  const payment = base();
  payment.post("/initiate", limiting(initiateLimit), async (req, res) => {
    const body = parseBody(initiateSchema, req.body);
    const result = await service.initiate(req.auth, req.portal ?? null, body);
    res.status(result.replayed ? 200 : 201).json({ payment: result });
  });
  payment.get("/:txnid/status", limiting(readLimit), async (req, res) => res.json({ payment: await service.status(req.auth, txnidOf(req)) }));

  const receipt = base();
  // The receipt as a downloadable PDF (a real file, not a print dialog). Own payments only, like the JSON receipt above.
  receipt.get("/:txnid/pdf", limiting(readLimit), async (req, res) => {
    const { bytes, filename } = await service.receiptPdf(req.auth, txnidOf(req));
    res.set({ "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${filename}"`, "X-Content-Type-Options": "nosniff", "Content-Length": String(bytes.length) });
    res.send(bytes);
  });
  receipt.get("/:txnid", limiting(readLimit), async (req, res) => res.json(await service.receipt(req.auth, txnidOf(req))));

  return { payment, receipt };
}
