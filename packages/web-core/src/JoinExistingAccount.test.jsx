import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { addressFromSearch, loginPath } from "./join/address.js";
import { enrolInTrip, enrolmentStatus } from "./api/enrolmentApi.js";
import { createFakeAdmin } from "./test/fakeAdmin.js";
import { createFakeBackend } from "./test/fakeBackend.js";
import { reply } from "./test/helpers.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

beforeAll(preloadRouteChunks, 60_000);
let user;
beforeEach(() => {
  user = userEvent.setup();
});
afterEach(() => vi.unstubAllGlobals());

const Where = () => {
  const l = useLocation();
  return <p data-testid="where">{l.pathname + l.search}</p>;
};
const visit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /><Where /></MemoryRouter>);
const where = () => screen.getByTestId("where").textContent;

const JAIPUR_ADDR = { school: "greenfield-public-school", branch: "main", trip: "jaipur-2026" };
const SHIMLA_ADDR = { school: "greenfield-public-school", branch: "main", trip: "shimla" };
const JAIPUR = { address: JAIPUR_ADDR, school: "Greenfield Public School", title: "Jaipur 2026", destination: "Jaipur", tourType: "domestic", paymentMode: "payment", academicYear: "2026-27" };
const SHIMLA = { address: SHIMLA_ADDR, school: "Greenfield Public School", title: "Shimla", destination: "Shimla", tourType: "domestic", paymentMode: "none" };
const info = (t, open = true) => reply(200, { school: { name: t.school }, trip: { title: t.title, destination: t.destination, tourType: t.tourType }, registrationOpen: open });
const LOGIN_HREF = "/parent/login?school=greenfield-public-school&branch=main&trip=shimla";

/** A signed-in parent whose only registration is Jaipur, opening Shimla's link (a trip they are not in). */
function parentOpeningShimla() {
  const be = createFakeBackend({ signedIn: true, join: SHIMLA });
  Object.assign(be.state, { currentId: "00000000-0000-4000-9000-000000000001", trip: JAIPUR, form: null });
  be.queue("GET /api/join/greenfield-public-school/main/shimla", info(SHIMLA));
  return be;
}

describe("an existing parent joining another trip chooses a role for it", () => {
  it("is asked first, and nothing is created until a role is chosen", async () => {
    const be = parentOpeningShimla();
    visit("/join/greenfield-public-school/main/shimla/continue");
    expect(await screen.findByRole("heading", { name: /Join .*Shimla/ })).toBeInTheDocument();
    const options = screen.getAllByRole("option").map((o) => [o.value, o.textContent]);
    expect(options).toEqual([["", "Select role"], ["student", "Student"], ["teacher", "Teacher"], ["team_leader", "Team Lead"]]);
    expect(be.calls("POST /api/enrolments/status")).toHaveLength(1);
    expect(be.calls("POST /api/enrolments")).toHaveLength(0);
  });

  it("shows the existing-account notice, before the role is confirmed and with no personal data in it", async () => {
    parentOpeningShimla();
    visit("/join/greenfield-public-school/main/shimla/continue");
    const notice = await screen.findByTestId("existing-account-notice");
    expect(notice).toHaveTextContent("Your account already exists. Your saved name, phone number and password will not be changed. Only your enrolment for this trip will be created or resumed.");
    expect(notice).toHaveAttribute("role", "note");
    // above the role choice and its confirm button, in reading order
    const role = screen.getByLabelText("Role");
    expect(notice.compareDocumentPosition(role) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(notice.textContent).not.toMatch(/@|\d{4}/);
  });

  it("asks for a choice before continuing", async () => {
    const be = parentOpeningShimla();
    visit("/join/greenfield-public-school/main/shimla/continue");
    await user.click(await screen.findByRole("button", { name: "Continue" }));
    expect(screen.getByText("Please select your role.")).toBeInTheDocument();
    expect(be.calls("POST /api/enrolments")).toHaveLength(0);
  });

  for (const [label, value] of [["Student", "student"], ["Teacher", "teacher"], ["Team Lead", "team_leader"]]) {
    it(`${label} is sent as "${value}" and the trip's own form opens`, async () => {
      const be = parentOpeningShimla();
      visit("/join/greenfield-public-school/main/shimla/continue");
      await user.selectOptions(await screen.findByLabelText("Role"), label);
      await user.click(screen.getByRole("button", { name: "Continue" }));
      expect(await screen.findByRole("region", { name: "Welcome message" })).toBeInTheDocument();
      expect(be.calls("POST /api/enrolments")[0].body).toEqual({ trip: SHIMLA_ADDR, participantRole: value });
      expect(be.state.joinedAs).toBe(value);
      expect(where()).toBe("/join/greenfield-public-school/main/shimla/continue");
    });
  }

  it("is not shown when the parent is already in the trip: it resumes with the same call as before (no role sent)", async () => {
    const be = createFakeBackend({ signedIn: true, join: JAIPUR });
    Object.assign(be.state, { currentId: "00000000-0000-4000-9000-000000000001", trip: JAIPUR, form: null });
    be.queue("GET /api/join/greenfield-public-school/main/jaipur-2026", info(JAIPUR));
    visit("/join/greenfield-public-school/main/jaipur-2026/continue");
    expect(await screen.findByRole("region", { name: "Welcome message" })).toBeInTheDocument();
    expect(screen.queryByLabelText("Role")).not.toBeInTheDocument();
    expect(screen.queryByTestId("existing-account-notice")).not.toBeInTheDocument();
    expect(be.calls("POST /api/enrolments")[0].body).toEqual({ trip: JAIPUR_ADDR });
  });
});

describe("the existing-account notice is not part of the new-registration flow", () => {
  it("the join page's register form (a new account) never shows it", async () => {
    const be = createFakeBackend({ signedIn: false, join: SHIMLA });
    be.queue("GET /api/join/greenfield-public-school/main/shimla", info(SHIMLA));
    visit("/join/greenfield-public-school/main/shimla/continue");
    await screen.findByRole("tab", { name: "Register" });
    expect(screen.queryByTestId("existing-account-notice")).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain("Your account already exists");
  });
});

describe("the enrolment client", () => {
  const ok = (body) => vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } })));

  it("sends a role only when given, and only the exact supported values", async () => {
    ok({ enrolled: true, created: true, enrolmentId: "e1" });
    await enrolInTrip(SHIMLA_ADDR);
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ trip: SHIMLA_ADDR });
    await enrolInTrip(SHIMLA_ADDR, { participantRole: "team_leader" });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({ trip: SHIMLA_ADDR, participantRole: "team_leader" });
    for (const bad of ["Team Leader", "team_lead", "Student", "sales", "admin", ""]) {
      await expect(enrolInTrip(SHIMLA_ADDR, { participantRole: bad })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(fetch).toHaveBeenCalledTimes(2); // a bad role never reaches the server
  });

  it("the status check only believes a boolean answer", async () => {
    ok({ enrolled: false, enrolmentId: null });
    expect(await enrolmentStatus(SHIMLA_ADDR)).toEqual({ enrolled: false, enrolmentId: null });
    ok({ enrolmentId: "x" });
    await expect(enrolmentStatus(SHIMLA_ADDR)).rejects.toMatchObject({ code: "SERVER_ERROR" });
  });
});

describe("every 'Log in to continue' link on the join pages keeps the trip", () => {
  it("loginPath carries the three public words, and only well-formed ones", () => {
    expect(loginPath(SHIMLA_ADDR)).toBe(LOGIN_HREF);
    expect(loginPath({ school: "X Y", branch: "main", trip: "t" })).toBe("/parent/login");
    expect(loginPath(null)).toBe("/parent/login");
    expect(addressFromSearch(new URLSearchParams(LOGIN_HREF.split("?")[1]))).toEqual(SHIMLA_ADDR);
    for (const q of ["school=a&branch=b", "school=../x&branch=b&trip=c", "school=a&branch=b&trip=//evil.example", ""]) {
      expect(addressFromSearch(new URLSearchParams(q))).toBeNull();
    }
  });

  const href = () => screen.getByRole("link", { name: "Log in to continue" }).getAttribute("href");

  it("the trip page that can't be opened", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: {} });
    visit("/join/greenfield-public-school/main/shimla");
    await screen.findByRole("heading", { name: "This page can't be opened" });
    expect(href()).toBe(LOGIN_HREF);
  });

  it("the continue page that can't be opened", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: {} });
    visit("/join/greenfield-public-school/main/shimla/continue");
    await screen.findByRole("heading", { name: "This page can't be opened" });
    expect(href()).toBe(LOGIN_HREF);
  });

  it("the continue page of a closed trip", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: { "greenfield-public-school/main/shimla": info(SHIMLA, false) } });
    visit("/join/greenfield-public-school/main/shimla/continue");
    await screen.findByText(/Registration isn't open for this trip/);
    expect(href()).toBe(LOGIN_HREF);
  });

  it("a retired secret-link address has no trip to keep, so it stays the plain login", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: {} });
    visit(`/join/${"a".repeat(43)}`);
    await screen.findByRole("heading", { name: "This older link no longer works" });
    expect(href()).toBe("/parent/login");
  });
});

describe("logging in from a trip's link returns to that trip", () => {
  const PASSWORD = "correct-horse-battery";
  const login = async () => {
    await user.type(await screen.findByLabelText(/email address/i), "parent@example.com");
    await user.type(screen.getByLabelText(/^password/i), PASSWORD);
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
  };

  it("goes back to the trip's own page, which then asks for the role", async () => {
    const be = createFakeBackend({ signedIn: false, join: SHIMLA, accounts: ["parent@example.com"], passwords: { "parent@example.com": PASSWORD } });
    Object.assign(be.state, { currentId: "00000000-0000-4000-9000-000000000001", trip: JAIPUR, form: null });
    be.queue("GET /api/join/greenfield-public-school/main/shimla", info(SHIMLA));
    visit(LOGIN_HREF);
    await login();
    expect(await screen.findByLabelText("Role")).toBeInTheDocument();
    expect(where()).toBe("/join/greenfield-public-school/main/shimla/continue");
  });

  it("a plain /parent/login stays where it is, as before", async () => {
    createFakeBackend({ signedIn: false, join: SHIMLA, accounts: ["parent@example.com"], passwords: { "parent@example.com": PASSWORD } });
    visit("/parent/login");
    await login();
    await screen.findByRole("button", { name: /Log out/ });
    expect(where()).toBe("/parent/login");
  });

  it("a malformed trip in the address is ignored: no redirect", async () => {
    createFakeBackend({ signedIn: false, join: SHIMLA, accounts: ["parent@example.com"], passwords: { "parent@example.com": PASSWORD } });
    visit("/parent/login?school=a&branch=b&trip=//evil.example");
    await login();
    await screen.findByRole("button", { name: /Log out/ });
    expect(where()).toBe("/parent/login?school=a&branch=b&trip=//evil.example");
  });
});
