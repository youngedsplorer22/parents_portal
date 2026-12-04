/**
 * The contract every payment provider meets. MockPaymentProvider implements it now; a PayUPaymentProvider will later.
 *
 *   name                      "mock" | "payu"                    stored on every transaction
 *   paymentMode               "SIMULATED" | "LIVE"
 *   successStatus             "MOCK_SUCCESS" | "SUCCESS"         the ONLY success word this provider may produce
 *   newTxnId()                -> string matching ^[A-Z0-9]{8,32}$ (PayU's txnid must be unique and alphanumeric)
 *   createPayment(txn)        -> { providerReference, redirect? }
 *                             redirect: { url, method, fields } when the parent must be sent to the provider (PayU); the
 *                             mock confirms in place, so it has none. Never contains a secret (hashes are built server-side
 *                             from the merchant salt, which only the provider module holds).
 *   verifyPayment(txn, input) -> { verified: boolean, providerReference?, failureCode? }
 *                             SERVER-SIDE proof only: for PayU, the response hash recomputed with the salt, plus a status
 *                             enquiry. A browser landing on surl/furl proves nothing and must never reach "verified".
 *   getPaymentStatus(txn)     -> "PENDING" | "VERIFIED" | "FAILED"   reconciliation lookup
 *
 * The payment service owns everything else (ownership, amount, idempotency, the atomic success transition, the receipt, the
 * registration submission), so swapping the provider changes none of it.
 */
const REQUIRED = ["newTxnId", "createPayment", "verifyPayment", "getPaymentStatus"];

export function assertProvider(p) {
  for (const fn of REQUIRED) if (typeof p?.[fn] !== "function") throw new Error(`payment provider is missing ${fn}()`);
  if (!["mock", "payu"].includes(p.name)) throw new Error("payment provider has an unknown name");
  if (p.name === "mock" && (p.successStatus !== "MOCK_SUCCESS" || p.paymentMode !== "SIMULATED")) throw new Error("the mock provider must be SIMULATED / MOCK_SUCCESS");
  if (p.name !== "mock" && (p.successStatus !== "SUCCESS" || p.paymentMode !== "LIVE")) throw new Error("a real provider must be LIVE / SUCCESS");
  return p;
}
