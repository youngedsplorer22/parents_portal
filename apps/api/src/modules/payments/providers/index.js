import { createMockProvider } from "./mock.js";

/** The configured provider, or null when online payment is off. PayU is added here later; nothing else needs to change. */
export function createProvider({ provider }, overrides = {}) {
  if (provider === "mock") return createMockProvider(overrides.mock);
  return null;
}
