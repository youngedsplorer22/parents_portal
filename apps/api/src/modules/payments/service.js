import { withTransaction } from "../../db/transaction.js";
import { AppError } from "../email-otp/errors.js";
import { referenceOf } from "../onboarding/service.js";
import * as repo from "./repository.js";
import { buildReceipt, newReceiptId } from "./receipt.js";
import { receiptFilename, renderReceiptPdf } from "./receipt-pdf.js";
import {
  paymentFailedError, paymentInProgressError, paymentNotConfiguredError, paymentNotFoundError, paymentNotRequiredError,
  paymentUnavailableError, portalMismatchError, receiptNotAvailableError,
} from "./errors.js";

const SUCCESS = new Set(["MOCK_SUCCESS", "SUCCESS"]);

/** What a client may see of a transaction: never the stored submission details, the provider reference or internals. */
const view = (t) => ({
  txnid: t.txnid,
  status: t.status,
  amountMinor: Number(t.amount_minor),
  currency: t.currency,
  paymentMode: t.payment_mode,
  simulated: t.payment_mode === "SIMULATED",
  receiptId: t.receipt_id ?? null,
  ...(t.status === "FAILED" ? { failureCode: t.failure_code } : {}),
});

/**
 * Payments for paid trips. The provider (mock now, PayU later) is the only part that knows about a gateway; this service owns
 * who may pay, how much (server configuration only), that one enrolment has at most one live payment, the single atomic step
 * that records a verified success, issues the receipt AND submits the registration, and who may read what. The payment lives on
 * the registration's own row (onboarding_details.payment_* columns), so one registration can only ever hold one payment.
 *
 *   amounts   template key -> paise, from server configuration (null/absent: payment is blocked for that portal)
 *   requireBinding  when true, only a request carrying a verified portal key for THIS trip's portal may pay
 */
export function createPaymentService({ db, provider, onboarding, amounts = {}, requireBinding = false, clock = () => new Date(), logger = console }) {
  const enabled = () => provider !== null;

  async function initiate(auth, portal, { enrolmentId, version, data, declarationVersion, signatureName }) {
    if (!enabled()) throw paymentUnavailableError();

    const started = await withTransaction(db, async (client) => {
      // The enrolment row is locked first, so two clicks (or two tabs) for the same registration are handled one at a time.
      const { trip, row } = await onboarding.lockEnrolmentForPayment(client, auth, enrolmentId);
      if (trip.payment_mode !== "payment") throw paymentNotRequiredError();
      const templateKey = `${trip.tour_type}_${trip.payment_mode}`;
      // The portal is decided by the server from its secret. A paid registration is paid for only from its own portal.
      if (requireBinding && !portal) throw portalMismatchError();
      if (portal && portal.templateKey !== templateKey) throw portalMismatchError();
      if (requireBinding || portal) {
        const { rows } = await client.query("SELECT is_deployed FROM school_details WHERE id = $1", [trip.trip_id]);
        if (!rows[0]?.is_deployed) throw portalMismatchError();
      }
      await repo.expireStale(client, row.id); // an attempt left PENDING for too long stops blocking
      const live = await repo.findLiveForEnrolment(client, row.id, { lock: true });
      if (live && SUCCESS.has(live.status)) return { txn: live, replay: true };
      if (live) throw paymentInProgressError();
      if (row.status === "submitted") throw new AppError(409, "ALREADY_SUBMITTED", "This form has already been submitted.");
      const amountMinor = amounts[templateKey];
      if (!Number.isInteger(amountMinor) || amountMinor <= 0) throw paymentNotConfiguredError();
      const newVersion = await onboarding.prepareForPayment(client, { row, version, data, declarationVersion, signatureName });
      const txn = await repo.insertPending(client, {
        txnid: provider.newTxnId(), onboardingId: row.id, amountMinor, provider: provider.name, paymentMode: provider.paymentMode,
        submission: { version: newVersion, declarationVersion, signatureName: signatureName.trim(), enrolmentId: row.id },
      });
      if (!txn) throw paymentInProgressError();
      return { txn, replay: false };
    });
    if (started.replay) return { ...view(started.txn), replayed: true };

    // Outside the database transaction: asking the provider may be slow (PayU: a redirect and later a callback).
    let created;
    try {
      created = await provider.createPayment(started.txn);
    } catch (err) {
      logger.error?.(`[payments] provider could not start ${started.txn.txnid}: ${err?.code ?? err?.message ?? "error"}`);
      await withTransaction(db, (c) => repo.markFailed(c, started.txn.id, "PROVIDER_UNAVAILABLE"));
      throw paymentUnavailableError();
    }
    // A provider that needs the parent to go elsewhere (PayU) returns a redirect; the payment then finishes in confirm(), from
    // the server-to-server callback, never from the browser coming back.
    if (created.redirect) return { ...view(started.txn), redirect: created.redirect };
    return confirm(started.txn.txnid);
  }

  /**
   * Verify with the provider (server side), then in ONE transaction: mark the payment successful, issue the receipt and submit
   * the registration. Safe to call twice (a repeated callback): a payment already settled is returned unchanged.
   */
  async function confirm(txnid) {
    const pending = await repo.findByTxnid(db, txnid);
    if (!pending) throw paymentNotFoundError();
    if (pending.status !== "PENDING") return view(pending);

    let verdict;
    try {
      verdict = await provider.verifyPayment(pending);
    } catch (err) {
      logger.error?.(`[payments] verification of ${txnid} failed: ${err?.code ?? err?.message ?? "error"}`);
      throw paymentUnavailableError();
    }
    if (!verdict?.verified) {
      await withTransaction(db, (c) => repo.markFailed(c, pending.id, verdict?.failureCode ?? "NOT_VERIFIED"));
      throw paymentFailedError(verdict?.failureCode);
    }

    let formId;
    let settled;
    try {
      settled = await withTransaction(db, async (client) => {
        const txn = await repo.findByTxnid(client, txnid, { lock: true });
        if (txn.status !== "PENDING") return { txn, already: true };
        const facts = await repo.findReceiptFacts(client, txn.onboarding_id);
        const auth = { registrationId: txn.login_id };
        const { submission } = txn;
        const submitted = await onboarding.submitWithin(
          client, auth,
          { version: submission.version, enrolmentId: submission.enrolmentId, data: undefined, declarationVersion: submission.declarationVersion, signatureName: submission.signatureName },
          { viaPayment: true },
        );
        formId = submitted.formId;
        const receiptId = newReceiptId();
        const receiptData = buildReceipt({ txn, receiptId, facts, provider, referenceOf, now: clock() });
        const done = await repo.markSuccess(client, txn.id, { status: provider.successStatus, providerReference: verdict.providerReference, receiptId, receiptData });
        return { txn: done, already: false };
      });
    } catch (err) {
      // The registration could not be submitted (changed elsewhere, closed trip...): nothing was recorded as paid.
      await withTransaction(db, (c) => repo.markFailed(c, pending.id, "SUBMIT_REFUSED")).catch(() => {});
      throw err;
    }
    if (!settled.already) await onboarding.afterSubmit(formId); // the PDF copy, in the background, as after any submission
    return { ...view(settled.txn), registrationSubmitted: true };
  }

  async function ownTxn(auth, txnid) {
    const txn = await repo.findOwnedByTxnid(db, auth.registrationId, txnid);
    if (!txn) throw paymentNotFoundError(); // someone else's payment is indistinguishable from none
    return txn;
  }

  // Reading a payment or its receipt needs online payment to be on, and is refused before any database read otherwise (so these
  // routes answer cleanly even where the payment columns do not exist yet).
  async function status(auth, txnid) {
    if (!enabled()) throw paymentUnavailableError();
    return view(await ownTxn(auth, txnid));
  }

  async function receipt(auth, txnid) {
    if (!enabled()) throw paymentUnavailableError();
    const txn = await ownTxn(auth, txnid);
    if (!SUCCESS.has(txn.status) || !txn.receipt_data) throw receiptNotAvailableError(txn.status);
    return { receipt: txn.receipt_data };
  }

  /** The same receipt as a PDF file, for the caller's own successful payment only (the stored receipt, never rebuilt from the request). */
  async function receiptPdf(auth, txnid) {
    const { receipt: r } = await receipt(auth, txnid);
    return { bytes: await renderReceiptPdf(r), filename: receiptFilename(r) };
  }

  return { enabled, initiate, confirm, status, receipt, receiptPdf };
}
