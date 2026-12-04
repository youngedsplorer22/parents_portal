import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { getDefinition } from "../../../apps/api/src/modules/onboarding/definitions.js";
import { validateForm as serverValidate } from "../../../apps/api/src/modules/onboarding/engine.js";
import { answerFields, displayValue, normalizeValue, validateForm } from "./onboarding/formEngine.js";
import { createFakeBackend } from "./test/fakeBackend.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

// One check for every portal template (domestic / international, with and without payment) and every participant role:
// a complete registration passes the same validation the final submission uses, a genuinely empty required answer does not,
// what the review page displays is what the validator reads, and the left sidebar has no Complete / Incomplete wording.
beforeAll(preloadRouteChunks, 60_000);
afterEach(() => vi.unstubAllGlobals());

const PORTALS = [["domestic", "none"], ["domestic", "payment"], ["international", "none"], ["international", "payment"]];
const ROLES = [["Student", "student"], ["Teacher", "teacher"], ["Team Leader", "team_leader"]];
const DATES = { dateOfBirth: "2015-03-02", passportIssueDate: "2020-01-10", passportExpiryDate: "2030-01-09", panHolderDob: "1985-03-02" };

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

for (const [tour, payment] of PORTALS) {
  describe(`${tour} ${payment === "payment" ? "paid" : "non-paid"} portal`, () => {
    for (const [roleLabel, role] of ROLES) {
      const def = getDefinition(tour, role);

      it(`a complete ${roleLabel} registration passes, on the page and on the server, and the review shows what is checked`, () => {
        const answers = sample(def);
        expect(validateForm(def, answers)).toEqual({});
        expect(serverValidate(def, answers)).toEqual({});
        for (const f of answerFields(def)) {
          // the review page's text is the very value the validator reads (normalised the same way)
          expect(displayValue(f, answers)).toBe(normalizeValue(f, answers[f.key]));
          expect(displayValue(f, answers)).not.toBe("—");
        }
      });

      it(`${roleLabel}: each genuinely empty required answer is refused, by name, and only that one`, () => {
        const answers = sample(def);
        for (const f of answerFields(def).filter((x) => x.required)) {
          for (const blank of ["", "   ", undefined]) {
            const data = { ...answers };
            if (blank === undefined) delete data[f.key];
            else data[f.key] = blank;
            expect(Object.keys(validateForm(def, data)), `${f.key} = ${JSON.stringify(blank)}`).toEqual([f.key]);
            expect(validateForm(def, data)[f.key]).toBe(`${f.label} is required.`);
            expect(Object.keys(serverValidate(def, data))).toEqual([f.key]);
          }
        }
      });
    }

    it("the left sidebar has no Complete / Incomplete wording and keeps steps, ticks and progress", async () => {
      const def = getDefinition(tour, "student");
      const trip = { address: { school: "abc-school", branch: "main", trip: "t-2027" }, school: "ABC School", title: "Trip", destination: "Somewhere", tourType: tour, paymentMode: payment };
      const be = createFakeBackend({ signedIn: true, join: trip });
      be.state.trip = trip;
      be.state.currentId = "11111111-1111-4111-8111-111111111111";
      be.state.form = { tourType: tour, role: "student", status: "draft", data: sample(def), currentSection: def.sections[0].id, version: 3, updatedAt: "2026-10-01T00:00:00.000Z" };
      render(<MemoryRouter initialEntries={["/parent"]}><AppRoutes /></MemoryRouter>);
      const nav = await screen.findByRole("navigation", { name: "Form sections" });
      expect(nav.textContent).not.toMatch(/complete|incomplete|checked|needs attention/i);
      expect(nav.querySelectorAll(".sr-only")).toHaveLength(0);
      const items = nav.querySelectorAll("li");
      expect(items).toHaveLength(def.sections.length + 1);
      def.sections.forEach((s, i) => {
        expect(items[i]).toHaveTextContent(`Step ${i + 1}`);
        expect(items[i]).toHaveTextContent(s.title);
        expect(items[i].querySelector("svg.lucide-check")).not.toBeNull(); // every section is filled in: a tick each
      });
      // a paid portal ends with "Review and payment"; a non-paid one keeps "Review & submit"
      expect(items[def.sections.length]).toHaveTextContent(payment === "payment" ? "Review and payment" : "Review & submit");
      expect(items[def.sections.length]).not.toHaveTextContent(payment === "payment" ? "Review & submit" : "Review and payment");
      expect(items[0].querySelector("button")).toHaveAttribute("aria-current", "step");
      expect(screen.getByRole("progressbar", { name: "Form completion" })).toBeInTheDocument();
    });

    it(`the final button is ${payment === "payment" ? "Make payment" : "Submit registration"} and it runs the one existing submission (declaration and signature still required)`, async () => {
      const user = userEvent.setup();
      const def = getDefinition(tour, "student");
      const trip = { address: { school: "abc-school", branch: "main", trip: "t-2027" }, school: "ABC School", title: "Trip", destination: "Somewhere", tourType: tour, paymentMode: payment };
      const be = createFakeBackend({ signedIn: true, join: trip });
      be.state.trip = trip;
      be.state.currentId = "11111111-1111-4111-8111-111111111111";
      be.state.form = { tourType: tour, role: "student", status: "draft", data: sample(def), currentSection: "review", version: 3, updatedAt: "2026-10-01T00:00:00.000Z" };
      render(<MemoryRouter initialEntries={["/parent"]}><AppRoutes /></MemoryRouter>);
      const paid = payment === "payment";
      const label = paid ? "Make payment" : "Submit registration";
      const other = paid ? "Submit registration" : "Make payment";
      const button = await screen.findByRole("button", { name: label }, { timeout: 5000 });
      expect(screen.queryByRole("button", { name: other })).toBeNull();
      expect(screen.getByRole("heading", { name: paid ? "Review and payment" : "Review & submit" })).toBeInTheDocument();
      // nothing is sent without the declaration and the typed signature, whatever the button says
      await user.click(button);
      expect(be.calls("POST /api/onboarding/submit")).toHaveLength(0);
      expect(await screen.findByText("Please confirm the declaration to submit.")).toBeInTheDocument();
      await user.click(screen.getByRole("checkbox", { name: /I confirm that the information provided/ }));
      await user.type(screen.getByLabelText(/Full name \(Digital Signature\)/), "Asha Rao");
      await user.click(button);
      // the existing submission, once, and only that: no payment request exists to be made
      expect(await screen.findByRole("heading", { name: "Registration submitted" })).toBeInTheDocument();
      expect(be.calls("POST /api/onboarding/submit")).toHaveLength(1);
      expect(be.calls().filter((c) => /pay/i.test(c.key))).toHaveLength(0);
    });
  });
}
