import { randomBytes } from "node:crypto";
import { minorToRupees } from "./amounts.js";

export const newReceiptId = () => `YER${randomBytes(7).toString("hex").toUpperCase()}`;

const TOUR_LABELS = { domestic: "Domestic Tour", international: "International Tour" };

/**
 * The receipt exactly as it is issued: stored once with the success and never rebuilt, so it cannot drift if a trip is renamed.
 * `simulated` is true for every mock payment, whatever else changes.
 */
export function buildReceipt({ txn, receiptId, facts, provider, referenceOf, now }) {
  const simulated = provider.paymentMode === "SIMULATED";
  return {
    receiptId,
    txnid: txn.txnid,
    serviceName: `Young Edsplorer ${TOUR_LABELS[facts.tour_type] ?? "Tour"}`,
    school: facts.branch_name ? `${facts.school_name} · ${facts.branch_name}` : facts.school_name,
    tripTitle: facts.trip_title,
    destination: facts.destination ?? null,
    academicYear: facts.academic_year ?? null,
    registrationReference: referenceOf(facts.onboarding_id),
    amountMinor: Number(txn.amount_minor),
    amount: minorToRupees(Number(txn.amount_minor)),
    currency: txn.currency,
    status: provider.successStatus,
    paymentMode: provider.paymentMode,
    simulated,
    notice: simulated ? "SIMULATED PAYMENT – NO MONEY COLLECTED" : null,
    customerName: `${facts.first_name} ${facts.last_name}`.trim(),
    customerEmail: facts.email_normalized,
    paidAt: now.toISOString(),
  };
}
