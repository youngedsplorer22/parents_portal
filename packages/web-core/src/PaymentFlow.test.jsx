import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { answerFields } from "./onboarding/formEngine.js";
import { getDefinition } from "../../../apps/api/src/modules/onboarding/definitions.js";
import { createFakeBackend } from "./test/fakeBackend.js";
import { preloadRouteChunks } from "./test/routeChunks.js";
import { apiError } from "./test/helpers.js";

// The simulated payment on the two paid portals: Make payment -> the server verifies -> only then the registration is submitted ->
// receipt -> Close -> the submitted dashboard. A failed payment submits nothing, keeps the answers and can be retried.
beforeAll(preloadRouteChunks, 60_000);
afterEach(() => vi.unstubAllGlobals());

const PORTALS = [["domestic", "none"], ["domestic", "payment"], ["international", "none"], ["international", "payment"]];
const DATES = { dateOfBirth: "2015-03-02", passportIssueDate: "2020-01-10", passportExpiryDate: "2030-01-09", panHolderDob: "1985-03-02" };
const ID = "11111111-1111-4111-8111-111111111111";

function sample(def) {
  const out = {};
  for (const f of answerFields(def)) {
    if (f.type === "select") out[f.key] = f.options[0];
    else if (f.type === "date") out[f.key] = DATES[f.key] ?? "2015-03-02";
    else if (f.rule === "phone") out[f.key] = "1234567899";
    else if (f.key === "passportNumber") out[f.key] = "P1234567";
    else if (f.key === "panNumber") out[f.key] = "ABCDE1234F";
    else if (f.rule === "personName") out[f.key] = "abc";
    else out[f.key] = f.key === "classSection" ? "4-B" : "abc";
  }
  return out;
}

function setup(tour, payment, { online = true } = {}) {
  const def = getDefinition(tour, "student");
  const trip = { address: { school: "abc-school", branch: "main", trip: "t-2027" }, school: "ABC School", title: "Trip 2027", destination: "Manali", tourType: tour, paymentMode: payment };
  const be = createFakeBackend({ signedIn: true, join: trip });
  be.state.trip = trip;
  be.state.paymentOnline = online;
  be.state.currentId = ID;
  be.state.form = { tourType: tour, role: "student", status: "draft", data: sample(def), currentSection: "review", version: 3, updatedAt: "2026-10-01T00:00:00.000Z" };
  const print = vi.fn();
  vi.stubGlobal("print", print);
  render(<MemoryRouter initialEntries={["/parent"]}><AppRoutes /></MemoryRouter>);
  return { be, print };
}
async function declareAndSign(user) {
  await user.click(screen.getByRole("checkbox", { name: /I confirm that the information provided/ }));
  await user.type(screen.getByLabelText(/Full name \(Digital Signature\)/), "Asha Rao");
}

for (const [tour, payment] of PORTALS) {
  const paid = payment === "payment";
  describe(`${tour} ${paid ? "paid" : "non-paid"} portal`, () => {
    if (paid) {
      it("Make payment: validates first, processes, submits only through the payment, shows the simulated receipt, and Close opens Personal Details", async () => {
        const user = userEvent.setup();
        const { be, print } = setup(tour, payment);
        const button = await screen.findByRole("button", { name: "Make payment" }, { timeout: 5000 });
        await user.click(button); // no declaration yet: nothing is sent
        expect(be.calls("POST /api/payment/initiate")).toHaveLength(0);
        expect(await screen.findByText("Please confirm the declaration to submit.")).toBeInTheDocument();
        await declareAndSign(user);
        await user.click(button);

        const dialog = await screen.findByRole("dialog", {}, { timeout: 5000 });
        // one payment request, with no amount, price, currency or trip in it; the page never calls the plain submit
        const calls = be.calls("POST /api/payment/initiate");
        expect(calls).toHaveLength(1);
        expect(Object.keys(calls[0].body).sort()).toEqual(["data", "declarationAccepted", "declarationVersion", "enrolmentId", "signatureName", "version"]);
        expect(be.calls("POST /api/onboarding/submit")).toHaveLength(0); // the page never calls the plain submit on a paid trip

        const receipt = within(dialog);
        expect(receipt.getByText("SIMULATED PAYMENT – NO MONEY COLLECTED")).toBeInTheDocument();
        expect(receipt.getByText(/^₹\s?12,980\.00$/)).toBeInTheDocument();
        for (const text of [/^YER\d{14}$/, /^YEM\d{18}$/, tour === "international" ? "Young Edsplorer International Tour" : "Young Edsplorer Domestic Tour", "Trip 2027", "ABC School", "Mock success (simulated)", "Simulated payment", be.state.user.email, `${be.state.user.firstName} ${be.state.user.lastName}`]) {
          expect(receipt.getAllByText(text).length).toBeGreaterThan(0);
        }
        expect(receipt.queryByText("Paid")).toBeNull(); // never shown as a real, plain SUCCESS
        expect(receipt.getByRole("button", { name: "Download receipt" })).toBeInTheDocument();

        await user.click(receipt.getByRole("button", { name: "Download receipt" }));
        expect(print).toHaveBeenCalledTimes(1);
        expect(screen.getByRole("dialog")).toBeInTheDocument(); // downloading does not close it

        await user.click(receipt.getByRole("button", { name: "Close" }));
        expect(await screen.findByRole("heading", { level: 1, name: "Personal Details" }, { timeout: 5000 })).toBeInTheDocument();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(be.state.form.status).toBe("submitted");
      });

      it("a failed payment: nothing submitted or locked, no receipt, answers kept, and a retry works", async () => {
        const user = userEvent.setup();
        const { be } = setup(tour, payment);
        const answers = { ...be.state.form.data };
        be.state.paymentOutcome = "CARD_DECLINED";
        const button = await screen.findByRole("button", { name: "Make payment" }, { timeout: 5000 });
        await declareAndSign(user);
        await user.click(button);
        expect(await screen.findByText(/The payment did not go through/)).toBeInTheDocument();
        expect(screen.queryByRole("dialog")).toBeNull();
        expect(be.state.form.status).toBe("draft");
        for (const [k, v] of Object.entries(answers)) expect(be.state.form.data[k]).toBe(v); // (the server adds the computed age)
        expect(be.calls("POST /api/onboarding/submit")).toHaveLength(0);
        expect(Object.keys(be.state.receipts)).toHaveLength(0);
        // the form is still there, answers intact, signature kept, button usable again
        expect(screen.getByLabelText(/Full name \(Digital Signature\)/)).toHaveValue("Asha Rao");
        be.state.paymentOutcome = "success";
        await user.click(screen.getByRole("button", { name: "Make payment" }));
        expect(await screen.findByRole("dialog", {}, { timeout: 5000 })).toBeInTheDocument();
        expect(be.state.form.status).toBe("submitted");
        expect(be.calls("POST /api/payment/initiate")).toHaveLength(2);
      });

      it("a double click makes one payment request", async () => {
        const user = userEvent.setup();
        const { be } = setup(tour, payment);
        const button = await screen.findByRole("button", { name: "Make payment" }, { timeout: 5000 });
        await declareAndSign(user);
        await user.dblClick(button);
        await screen.findByRole("dialog", {}, { timeout: 5000 });
        expect(be.calls("POST /api/payment/initiate")).toHaveLength(1);
        expect(be.calls("PUT /api/onboarding")).toHaveLength(1); // no second save after the form was locked by the payment
      });

      it("a payment that went through but whose receipt could not load can be shown again without paying again", async () => {
        const user = userEvent.setup();
        const { be } = setup(tour, payment);
        be.queue("GET /api/receipt/YEM000000000000000001", () => apiError(500, "SERVER_ERROR"));
        const button = await screen.findByRole("button", { name: "Make payment" }, { timeout: 5000 });
        await declareAndSign(user);
        await user.click(button);
        expect(await screen.findByText(/payment went through and your registration is submitted/)).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Show receipt" }));
        expect(await screen.findByRole("dialog", {}, { timeout: 5000 })).toBeInTheDocument();
        expect(be.calls("POST /api/payment/initiate")).toHaveLength(1);
      });
    } else {
      it("is unchanged: Submit registration submits straight away, with no payment request and no receipt", async () => {
        const user = userEvent.setup();
        const { be } = setup(tour, payment);
        const button = await screen.findByRole("button", { name: "Submit registration" }, { timeout: 5000 });
        expect(screen.queryByRole("button", { name: "Make payment" })).toBeNull();
        await declareAndSign(user);
        await user.click(button);
        expect(await screen.findByRole("heading", { name: "Registration submitted" }, { timeout: 5000 })).toBeInTheDocument();
        expect(be.calls("POST /api/onboarding/submit")).toHaveLength(1);
        expect(be.calls().filter((c) => /payment|receipt/.test(c.key))).toHaveLength(0);
        expect(screen.queryByRole("dialog")).toBeNull();
      });
    }
  });
}

describe("a paid portal with online payment switched off", () => {
  it("keeps the earlier behaviour: Make payment runs the plain submission, no payment request", async () => {
    const user = userEvent.setup();
    const { be } = setup("domestic", "payment", { online: false });
    const button = await screen.findByRole("button", { name: "Make payment" }, { timeout: 5000 });
    await declareAndSign(user);
    await user.click(button);
    expect(await screen.findByRole("heading", { name: "Registration submitted" }, { timeout: 5000 })).toBeInTheDocument();
    expect(be.calls("POST /api/payment/initiate")).toHaveLength(0);
    await waitFor(() => expect(be.calls("POST /api/onboarding/submit")).toHaveLength(1));
  });
});

describe("receipt print rules", () => {
  // eslint-disable-next-line no-undef
  const css = readFileSync(resolve(process.cwd(), "src/components/onboarding/PaymentReceipt.css"), "utf8");
  const print = css.slice(css.indexOf("@media print"));
  it("printing shows only the receipt: the page behind and the buttons are hidden, on white A4", () => {
    expect(print).toMatch(/@page\s*\{\s*size:\s*A4/);
    expect(print).toMatch(/#root\s*\{\s*display:\s*none\s*!important/);
    expect(print).toMatch(/\.receipt-actions\s*\{\s*display:\s*none\s*!important/);
    expect(print).toMatch(/background:\s*#fff\s*!important/);
    expect(print).toMatch(/break-inside:\s*avoid/);
  });
  it("the Download and Close buttons sit side by side", () => {
    expect(css).toMatch(/\.receipt-actions\s*\{[^}]*grid-template-columns:\s*1fr 1fr/);
  });
});
