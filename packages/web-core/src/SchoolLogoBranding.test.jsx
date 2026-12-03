import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { createFakeAdmin } from "./test/fakeAdmin.js";
import { createFakeBackend } from "./test/fakeBackend.js";
import { reply } from "./test/helpers.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

// "Young Edsplorer × school logo": the logo Sales uploaded for the trip in the registration link appears on that school's
// login page, registration page and signed-in pages, and nowhere else. With no uploaded logo, or none that loads, the page
// shows the Young Edsplorer logo alone and keeps working.
beforeAll(preloadRouteChunks, 60_000);
afterEach(() => vi.unstubAllGlobals());

const A = { key: "greenfield-public-school/kolkata/winter", name: "Greenfield Public School", branch: "Kolkata", logo: "/api/school-logos/greenfield-public-school/kolkata?v=1" };
const B = { key: "riverdale-academy/delhi/spring", name: "Riverdale Academy", branch: "Delhi", logo: "/api/school-logos/riverdale-academy/delhi?v=5" };
const info = (s, over = {}) => reply(200, { school: { name: s.name, branch: s.branch, ...(s.logo ? { logo: s.logo } : {}) }, trip: { title: "Trip", destination: "Manali", tourType: "domestic" }, registrationOpen: true, ...over });
const at = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter>);
const schoolImgs = () => [...document.querySelectorAll(".school-logo img")].map((i) => i.getAttribute("src"));
const yeLogos = () => screen.getAllByAltText("Young Edsplorer");
const onlyYoungEdsplorer = () => {
  expect(schoolImgs()).toEqual([]);
  expect(document.querySelector(".portal-cross")).toBeNull();
  expect(document.querySelector(".school-logo")).toBeNull();
  expect(yeLogos().length).toBeGreaterThan(0);
};
const continuePage = async (s, joinResponses) => {
  createFakeAdmin({ signedIn: false, joinResponses: joinResponses ?? { [s.key]: info(s) } });
  at(`/join/${s.key}/continue`);
  await screen.findByRole("tab", { name: "Register" });
};

describe("the login and registration pages of a trip's own link", () => {
  it("the registration page shows Young Edsplorer × that school's logo", async () => {
    await continuePage(A);
    expect(schoolImgs()).toEqual([A.logo]);
    expect(screen.getByRole("img", { name: `${A.name} logo` })).toHaveAttribute("src", A.logo);
    expect(screen.getByRole("group", { name: `Young Edsplorer in partnership with ${A.name}` })).toBeInTheDocument();
    expect(document.querySelector(".portal-cross")).toHaveTextContent("×");
    expect(screen.getByLabelText(/first name/i)).toBeInTheDocument(); // the form is all still there
  });

  it("the login page of the same link shows the same two logos, and the login form works as before", async () => {
    await continuePage(A);
    await userEvent.setup().click(screen.getByRole("tab", { name: "Login" }));
    expect(schoolImgs()).toEqual([A.logo]);
    expect(yeLogos()).toHaveLength(1);
    expect(screen.getByRole("button", { name: /Send OTP/ })).toBeInTheDocument();
    expect(screen.getByLabelText(/email address/i)).toBeInTheDocument();
  });

  it("different schools get different logos, each only its own", async () => {
    await continuePage(A);
    expect(schoolImgs()).toEqual([A.logo]);
    expect(document.body.innerHTML).not.toContain(B.logo);
    document.body.innerHTML = "";
    await continuePage(B);
    expect(schoolImgs()).toEqual([B.logo]);
    expect(document.body.innerHTML).not.toContain(A.logo);
  });

  it("replacing the logo shows the new one the next time the page opens, with no re-registration", async () => {
    await continuePage(A);
    expect(schoolImgs()).toEqual([A.logo]);
    const replaced = "/api/school-logos/greenfield-public-school/kolkata?v=2";
    document.body.innerHTML = "";
    await continuePage(A, { [A.key]: info({ ...A, logo: replaced }) });
    expect(schoolImgs()).toEqual([replaced]);
    expect(document.body.innerHTML).not.toContain(A.logo);
  });

  it("a school with no uploaded logo shows the Young Edsplorer logo alone: no placeholder, no ×", async () => {
    await continuePage({ ...A, logo: null });
    onlyYoungEdsplorer();
    expect(screen.queryByText("School logo")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/first name/i)).toBeInTheDocument();
  });

  it("a logo that fails to load drops back to Young Edsplorer alone, and registration and login still work", async () => {
    await continuePage(A);
    fireEvent.error(screen.getByAltText(`${A.name} logo`));
    onlyYoungEdsplorer();
    expect(screen.getByLabelText(/first name/i)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("tab", { name: "Login" }));
    expect(screen.getByRole("button", { name: /Send OTP/ })).toBeInTheDocument();
  });

  it("the logo is an image from the server's own logo address only, never another site or script", async () => {
    await continuePage({ ...A, logo: "https://evil.example/x.png" });
    onlyYoungEdsplorer();
    expect(document.body.innerHTML).not.toContain("evil.example");
  });
});

describe("an invalid or missing trip context never shows a school's logo", () => {
  it("the plain login address, with no trip link, shows Young Edsplorer alone", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: { [A.key]: info(A), [B.key]: info(B) } });
    at("/parent/login");
    await screen.findByRole("tab", { name: "Login" });
    onlyYoungEdsplorer();
    expect(document.body.innerHTML).not.toContain("/api/school-logos");
  });

  it("an unknown, private or closed trip says so and shows no school logo, whatever other schools have", async () => {
    createFakeAdmin({
      signedIn: false,
      joinResponses: { "no-such/main/trip": reply(404, { error: { code: "TRIP_NOT_FOUND", message: "That page is not available." } }), [A.key]: info(A), [B.key]: info(B) },
    });
    at("/join/no-such/main/trip/continue");
    expect(await screen.findByText(/can't be opened/i)).toBeInTheDocument();
    expect(schoolImgs()).toEqual([]);
    expect(document.body.innerHTML).not.toContain("/api/school-logos");
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
  });

  it("a trip that is not taking registrations shows no registration form, and no logo of another school", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: { [A.key]: info({ ...A, logo: null }, { registrationOpen: false }), [B.key]: info(B) } });
    at(`/join/${A.key}/continue`);
    expect(await screen.findByText(/isn't open for this trip/i)).toBeInTheDocument();
    expect(document.body.innerHTML).not.toContain(B.logo);
  });
});

describe("inside the parent dashboard and every page after login", () => {
  const SUBMITTED = { tourType: "domestic", role: "student", status: "submitted", data: { fullName: "Asha Rao" }, currentSection: "review", version: 3, updatedAt: "2026-10-01T00:00:00.000Z", submittedAt: "2026-10-01T00:00:00.000Z" };
  const trip = (s, schoolLogo) => ({ address: { school: s.key.split("/")[0], branch: s.key.split("/")[1], trip: s.key.split("/")[2] }, school: s.name, title: "Trip", destination: "Manali", tourType: "domestic", paymentMode: "none", ...(schoolLogo !== undefined ? { schoolLogo } : {}) });
  const dashboard = async (s, schoolLogo) => {
    const t = trip(s, schoolLogo);
    const be = createFakeBackend({ signedIn: true, join: t });
    be.state.trip = t;
    be.state.form = SUBMITTED;
    be.state.currentId = "11111111-1111-4111-8111-111111111111";
    at("/parent");
    await screen.findByRole("heading", { name: "Registration submitted" });
    return document.querySelector(".portal-header");
  };

  it("the dashboard header shows Young Edsplorer × the registration's own school logo", async () => {
    const header = await dashboard(A, A.logo);
    expect(within(header).getByAltText(`${A.name} logo`)).toHaveAttribute("src", A.logo);
    expect(within(header).getByText("×")).toBeInTheDocument();
    expect(within(header).getByAltText("Young Edsplorer")).toBeInTheDocument();
    expect(within(header).getByText(/Hi, /)).toBeInTheDocument();
  });

  it("another school's logo never appears in this school's dashboard", async () => {
    await dashboard(B, B.logo);
    expect(schoolImgs()).toEqual([B.logo]);
    expect(document.body.innerHTML).not.toContain(A.logo);
  });

  it("with no uploaded logo the dashboard header shows Young Edsplorer alone", async () => {
    const header = await dashboard(A, null);
    expect(within(header).getAllByRole("img").map((i) => i.getAttribute("alt"))).toEqual(["Young Edsplorer"]);
    expect(within(header).queryByText("×")).toBeNull();
  });

  it("a dashboard logo that fails to load drops back to Young Edsplorer alone and the dashboard still works", async () => {
    const header = await dashboard(A, A.logo);
    fireEvent.error(within(header).getByAltText(`${A.name} logo`));
    expect(schoolImgs()).toEqual([]);
    expect(screen.getByRole("heading", { name: "Registration submitted" })).toBeInTheDocument();
  });
});
