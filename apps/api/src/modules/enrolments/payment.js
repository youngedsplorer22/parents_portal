/**
 * What the parent may be told about payment for a trip, from persisted records only.
 *
 * There is no real payment gateway. With the simulated provider switched on (PAYMENT_PROVIDER=mock) a paid trip reports
 * status "mock"; otherwise "not_configured". Payments themselves live in the onboarding_details.payment_* columns (modules/payments); nothing in
 * this module may report success on its own.
 */
export function paymentView(paymentMode, provider = null) {
  // "mock": the simulated provider is switched on, so Make payment takes a (simulated) payment. Otherwise payment is not set up.
  if (paymentMode === "payment") return { required: true, status: provider === "mock" ? "mock" : "not_configured" };
  return { required: false, status: "not_required" };
}
