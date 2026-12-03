import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { createFakeAdmin } from "./test/fakeAdmin.js";
import { createFakeBackend } from "./test/fakeBackend.js";
import { reply } from "./test/helpers.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

// Parents and students never see anything about Young Edsplorer staff or a Sales log in, on any of the four portals. The Sales
// sign-in itself is unchanged: /sales/login still opens the common login page, and the Sales dashboard keeps its own navigation.
beforeAll(preloadRouteChunks, 60_000);
afterEach(() => vi.unstubAllGlobals());

const PORTALS = ["domestic-free", "domestic-paid", "international-free", "international-paid"];
const KEY = "abc-school/main/jaipur-2027";
const DEPLOYMENT = { school: "abc-school", branch: "main", trip: "jaipur-2027", schoolName: "ABC School", tripTitle: "Jaipur Heritage Tour", destination: "Jaipur", logo: null };
const JOIN = { school: { name: "ABC School", branch: "Main" }, trip: { title: "Jaipur", destination: "Jaipur", tourType: "domestic" }, registrationOpen: true };
const at = (path, target, deployment = DEPLOYMENT) =>
  render(<MemoryRouter initialEntries={[path]}><AppRoutes target={target} deployment={deployment} /></MemoryRouter>);
const FORBIDDEN = /sales|young edsplorer staff|work for young edsplorer|parent portal\./i;
const clean = () => {
  expect(document.body.textContent).not.toMatch(FORBIDDEN);
  expect(document.querySelector('a[href*="sales"]')).toBeNull();
};

for (const target of PORTALS) {
  describe(`${target} portal`, () => {
    it("landing page", async () => {
      createFakeAdmin({ signedIn: false });
      at("/", target);
      await screen.findByRole("heading", { level: 1 });
      clean();
    });

    it("common login page and registration page of the trip's link", async () => {
      createFakeAdmin({ signedIn: false, joinResponses: { [KEY]: reply(200, JOIN) } });
      at(`/join/${KEY}/continue`, target);
      await screen.findByRole("tab", { name: "Register" });
      clean();
      document.body.innerHTML = "";
      createFakeAdmin({ signedIn: false });
      at("/parent/login", target);
      await screen.findByRole("tab", { name: "Login" });
      clean();
    });

    it("trip page, an unavailable trip, and the not-set-up page", async () => {
      createFakeAdmin({ signedIn: false, joinResponses: { [KEY]: reply(200, JOIN) } });
      at(`/join/${KEY}`, target);
      await screen.findByRole("link", { name: "Register or log in" });
      clean();
      document.body.innerHTML = "";
      createFakeAdmin({ signedIn: false });
      at("/join/old-school/main/goa-2026", target);
      await screen.findByText(/closed or no longer available/i);
      clean();
      document.body.innerHTML = "";
      createFakeAdmin({ signedIn: false });
      at("/", target, null);
      await screen.findByText(/isn't set up yet/i);
      clean();
    });

    it("signed in with no registration: the notice asks for the trip registration and says nothing about Sales", async () => {
      createFakeBackend({ signedIn: true });
      at("/parent", target);
      expect(await screen.findByRole("heading", { name: "Open your school's trip registration link" })).toBeInTheDocument();
      expect(screen.getByText(/Please complete your trip registration/)).toBeInTheDocument();
      clean();
    });
  });
}

describe("the Sales sign-in itself is unchanged", () => {
  it("/sales/login still opens the common login page", async () => {
    createFakeAdmin({ signedIn: false });
    at("/sales/login", "domestic-free");
    expect(await screen.findByRole("tab", { name: "Login" })).toBeInTheDocument();
  });

  it("the Sales dashboard keeps its own navigation", async () => {
    const be = createFakeAdmin({ role: "sales" });
    const school = be.addSchool({ name: "ABC School", branch: "Jaipur" });
    be.assign(be.addTrip(school.id, { title: "Jaipur 2027", status: "active" }).id);
    at("/sales", "domestic-free");
    await screen.findByRole("heading", { name: "Sales dashboard" });
    expect(screen.getAllByRole("link", { name: "Manage trip" }).length).toBeGreaterThan(0);
  });
});
