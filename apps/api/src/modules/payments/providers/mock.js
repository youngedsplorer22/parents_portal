import { randomBytes } from "node:crypto";
import { assertProvider } from "./contract.js";

/**
 * The simulated provider. It collects NO money and contacts nobody: it confirms in place, and its only success word is
 * MOCK_SUCCESS. `outcome(txn)` lets tests choose "success" or a failure code; by default every attempt is a mock success.
 */
export function createMockProvider({ outcome = () => "success" } = {}) {
  const decide = (txn) => outcome(txn) ?? "success";
  return assertProvider({
    name: "mock",
    paymentMode: "SIMULATED",
    successStatus: "MOCK_SUCCESS",
    newTxnId: () => `YEM${randomBytes(9).toString("hex").toUpperCase()}`,
    async createPayment(txn) {
      return { providerReference: `MOCK-${txn.txnid}` };
    },
    async verifyPayment(txn) {
      const result = decide(txn);
      return result === "success" ? { verified: true, providerReference: `MOCK-${txn.txnid}` } : { verified: false, failureCode: String(result) };
    },
    async getPaymentStatus(txn) {
      return decide(txn) === "success" ? "VERIFIED" : "FAILED";
    },
  });
}
