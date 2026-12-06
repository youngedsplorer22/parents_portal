// Client for /api/payment and /api/receipt. The server decides the amount, the trip and whether a payment succeeded;
// nothing here sends or trusts a price. A success is believed only when the server says the payment is verified.
import { ApiError, apiFetch, getJson, postJson } from "./http.js";
import { saveFile } from "./onboardingApi.js";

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

/**
 * The receipt as a real PDF file from the server (not the print dialog). Resolves to { blob, filename } only for a response
 * that really is a non-empty PDF; anything else is an error and nothing is saved.
 */
export async function fetchReceiptPdf(txnid, { signal, receiptId } = {}) {
  if (!TXNID.test(txnid)) throw new ApiError("SERVER_ERROR");
  let res;
  try {
    res = await apiFetch(`/api/receipt/${encodeURIComponent(txnid)}/pdf`, { method: "GET", headers: { Accept: "application/pdf" }, credentials: "same-origin", cache: "no-store", signal });
  } catch (err) {
    if (err?.name === "AbortError") throw err;
    throw new ApiError("NETWORK_ERROR");
  }
  if (!res.ok) {
    let error = null;
    try {
      error = (await res.json())?.error;
    } catch {
      // not JSON
    }
    throw new ApiError(error?.code ?? "SERVER_ERROR", { status: res.status, details: error ?? {} });
  }
  if (!/^application\/pdf\b/i.test(res.headers.get("Content-Type") ?? "")) throw new ApiError("SERVER_ERROR", { status: res.status });
  const blob = await res.blob();
  if (blob.size === 0) throw new ApiError("SERVER_ERROR", { status: res.status });
  const named = /filename="(YED-Payment-Receipt-[A-Za-z0-9_-]+\.pdf)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1];
  return { blob, filename: named ?? `YED-Payment-Receipt-${String(receiptId ?? "").replace(/[^A-Za-z0-9_-]/g, "")}.pdf`.replace("Receipt-.pdf", "Receipt.pdf") };
}

/** Downloads the receipt PDF to the parent's device. */
export async function downloadReceiptPdf(txnid, receiptId, { signal } = {}) {
  const { blob, filename } = await fetchReceiptPdf(txnid, { signal, receiptId });
  saveFile(blob, filename);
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
