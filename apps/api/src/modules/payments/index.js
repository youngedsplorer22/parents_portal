import { createProvider } from "./providers/index.js";
import { createPaymentRouters } from "./routes.js";
import { createPaymentService } from "./service.js";

/**
 * Payments for paid trips. `config` = { provider: "disabled" | "mock", amounts: { template key: paise } }.
 * With the provider disabled (the default) every payment route answers 503 and nothing else in the app changes.
 */
export function createPaymentsModule({ db, config = {}, onboarding, requireSession, clock, logger, providerOverride, requireBinding = false, limits }) {
  const provider = providerOverride ?? createProvider({ provider: config.provider ?? "disabled" });
  const service = createPaymentService({ db, provider, onboarding, amounts: config.amounts ?? {}, requireBinding, clock, logger });
  const routers = createPaymentRouters({ service, requireSession, ...(limits ? { limits } : {}) });
  return { service, provider, routers, paymentPath: "/api/payment", receiptPath: "/api/receipt" };
}
