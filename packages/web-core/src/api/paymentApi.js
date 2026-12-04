// Client for /api/payment and /api/receipt. The server decides the amount, the trip and whether a payment succeeded;
// nothing here sends or trusts a price. A success is believed only when the server says the payment is verified.
import { ApiError, getJson, postJson } from "./http.js";

const TXNID = /^[A-Z0-9]{8,32}$/;
const SUCCESS = ["MOCK_SUCCESS", "SUCCESS"];

/**
 * Starts the payment for one of the parent's registrations and (after the server has verified it) submits the registration.
 * Resolves to the transaction only when the server confirms a verified success AND that the registration is submitted.
 */
export async function initiatePayment({ enrolmentId, version, data, declarationVersion, signatureName }, { signal } = {}) {
  const res = await postJson("/api/payment/initiate", { enrolmentId, version, declarationAccepted: true, declarationVersion, signatureName, ...(data ? { data } : {}) }, signal);
  const p = res.payment;
  if (!p || !TXNID.test(p.txnid) || !SUCCESS.includes(p.status)) throw new ApiError("SERVER_ERROR");
  return { txnid: p.txnid, status: p.status, simulated: p.simulated === true, replayed: p.replayed === true };
}

/** The receipt the server issued for one of the parent's own successful payments. */
export async function fetchReceipt(txnid, { signal } = {}) {
  if (!TXNID.test(txnid)) throw new ApiError("SERVER_ERROR");
  const { receipt: r } = await getJson(`/api/receipt/${encodeURIComponent(txnid)}`, signal);
  if (!r || r.txnid !== txnid || !SUCCESS.includes(r.status) || !Number.isInteger(r.amountMinor) || typeof r.receiptId !== "string") throw new ApiError("SERVER_ERROR");
  const s = (v) => (typeof v === "string" ? v : "");
  return {
    receiptId: r.receiptId, txnid: r.txnid, serviceName: s(r.serviceName), school: s(r.school), tripTitle: s(r.tripTitle), destination: s(r.destination),
    registrationReference: s(r.registrationReference), amountMinor: r.amountMinor, currency: s(r.currency) || "INR", status: r.status,
    paymentMode: s(r.paymentMode), simulated: r.simulated === true, notice: s(r.notice), customerName: s(r.customerName), customerEmail: s(r.customerEmail), paidAt: s(r.paidAt),
  };
}

export function paymentErrorMessage(err) {
  switch (err?.code) {
    case "PAYMENT_FAILED":
      return "The payment did not go through. Nothing was submitted and your answers are saved. Please try again.";
    case "PAYMENT_IN_PROGRESS":
      return "A payment for this registration is already in progress. Please wait a moment.";
    case "PAYMENT_NOT_CONFIGURED":
      return "Payment is not set up for this trip yet. Please contact your school or Young Edsplorer.";
    case "PAYMENT_UNAVAILABLE":
      return "Payment is not available right now. Please try again in a little while.";
    case "PORTAL_MISMATCH":
      return "This registration cannot be paid for from this page. Please use the link your school gave you.";
    case "FORM_INCOMPLETE":
      return "Some required answers are missing or invalid. Please check the highlighted sections.";
    case "VERSION_CONFLICT":
      return "This form was changed in another tab or device. Reload to see the latest version.";
    case "NETWORK_ERROR":
      return "Can't reach the server. No payment was made. Please try again.";
    case "UNAUTHENTICATED":
      return "Your session has ended. Please log in again.";
    case "RATE_LIMITED":
      return "Too many attempts. Please wait a moment and try again.";
    default:
      return "Something went wrong and no payment was made. Please try again.";
  }
}
