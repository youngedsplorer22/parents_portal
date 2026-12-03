import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { createFakeAdmin } from "./test/fakeAdmin.js";
import { PASSWORD, createFakeBackend } from "./test/fakeBackend.js";
import { apiError, deferred, reply, storageIsEmpty, watchConsole } from "./test/helpers.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

// Load the lazy route chunks outside the timed assertions (see test/routeChunks.js).
beforeAll(preloadRouteChunks, 60_000);

let user;
beforeEach(() => {
  user = userEvent.setup();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const at = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /></MemoryRouter>);
const JOIN_KEY = "greenfield-public-school/main/winter-trip"; // a trip page's address words (no secret)
const JOIN_PATH = `/join/${JOIN_KEY}`;
const info = (over = {}) => ({
  school: { name: "Greenfield Public School" },
  trip: { title: "Winter Trip", destination: "Manali", tourType: "domestic" },
  registrationOpen: true,
  ...over,
});

describe("routing", () => {
  it("'/' is the parent landing with a Sales login link; /sales/login is the Sales sign-in; /parent is the parent portal", async () => {
    createFakeAdmin({ signedIn: false });
    const v = at("/");
    expect(await screen.findByRole("heading", { name: "Registration" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sales staff? Log in" })).toHaveAttribute("href", "/sales/login");
    v.unmount();
    const w = at("/sales/login");
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
    w.unmount();
    at("/parent");
    expect(await screen.findByRole("tab", { name: "Register" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Login" })).toBeInTheDocument();
  });

  it("unknown addresses show 'Page not found', not the parent portal", async () => {
    createFakeAdmin({ signedIn: false });
    at("/something/else");
    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
  });

  it("/admin never shows the parent portal, and the parent portal never makes staff calls", async () => {
    const be = createFakeAdmin({ signedIn: false });
    at("/parent");
    await screen.findByRole("tab", { name: "Register" });
    expect(be.calls(/\/api\/sales/)).toHaveLength(0);
  });
});

describe("/join/:school/:branch/:trip: a trip's public registration page", () => {
  it("shows the logo, with no school name, city or 'Parent registration' text", async () => {
    createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info()) } });
    at(JOIN_PATH);
    await screen.findByRole("link", { name: "Register or log in" });
    expect(screen.getByAltText("Young Edsplorer")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { level: 1 })).not.toBeInTheDocument();
    expect(screen.queryByText("Greenfield Public School")).not.toBeInTheDocument();
    expect(screen.queryByText("Parent registration")).not.toBeInTheDocument();
  });

  it("shows the trip facts and that registration is open, with a way on", async () => {
    createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info({ trip: { title: "Japan Trip", destination: "Tokyo", tourType: "international" } })) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(screen.getByText("Japan Trip")).toBeInTheDocument();
    expect(screen.getByText("Tokyo")).toBeInTheDocument();
    expect(screen.getByText("International tour")).toBeInTheDocument();
    expect(screen.getByText("Registration is open for this trip.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Register or log in" })).toHaveAttribute("href", `${JOIN_PATH}/continue`);
  });

  it("offers no school or trip fields: nothing the parent can type or pick", async () => {
    createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info()) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("a trip that isn't open says so and offers no way to register", async () => {
    createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info({ registrationOpen: false })) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(screen.getByText(/Registration isn't open for this trip right now/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Register or log in/ })).not.toBeInTheDocument();
  });

  it("omits the destination row when there is none", async () => {
    createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info({ trip: { title: "Trip", destination: null, tourType: "domestic" } })) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(screen.queryByText("Destination")).not.toBeInTheDocument();
  });

  it("shows a loading state first", async () => {
    const pending = deferred();
    const be = createFakeAdmin();
    be.queue(`GET /api/join/${JOIN_KEY}`, () => pending.promise);
    at(JOIN_PATH);
    expect(screen.getByRole("status")).toHaveTextContent("Opening the registration page…");
    await act(async () => pending.resolve(reply(200, info())));
    await screen.findByText("Type");
  });

  it("an unknown, private or archived trip (all the same to the server) gets one clear message, and a way to log in to an existing registration", async () => {
    createFakeAdmin();
    at(JOIN_PATH);
    expect(await screen.findByRole("alert")).toHaveTextContent("This registration page isn't available. Please check the address with your school.");
    expect(screen.getByRole("heading", { name: "This page can't be opened" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /Register or log in/ })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Log in to continue" })).toHaveAttribute("href", "/parent/login");
  });

  it("malformed address words are refused without asking the server", async () => {
    const be = createFakeAdmin();
    at("/join/Greenfield School/main/winter-trip");
    expect(await screen.findByRole("alert")).toHaveTextContent("This registration page isn't available.");
    expect(be.calls(/\/api\/join/)).toHaveLength(0);
  });

  it.each([
    [429, "RATE_LIMITED", /Too many requests/],
  ])("%s %s is explained", async (status, code, message) => {
    const be = createFakeAdmin();
    be.queue(`GET /api/join/${JOIN_KEY}`, apiError(status, code));
    at(JOIN_PATH);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });

  it("a network failure is explained", async () => {
    const be = createFakeAdmin();
    be.queue(`GET /api/join/${JOIN_KEY}`, () => {
      throw new TypeError("Failed to fetch");
    });
    at(JOIN_PATH);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Can't reach the server/);
  });

  it("makes exactly one request, for those three words, stores nothing and logs nothing", async () => {
    const logged = watchConsole();
    const be = createFakeAdmin({ joinResponses: { [JOIN_KEY]: reply(200, info()) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(be.calls()).toHaveLength(1);
    expect(be.calls()[0].url).toBe(`/api/join/${JOIN_KEY}`);
    expect(storageIsEmpty()).toBe(true);
    expect(logged("winter-trip")).toBe(false);
  });
});

describe("from the public page into registration", () => {
  it("'Register or log in' opens the portal still knowing the school, and sends nothing extra before that", async () => {
    const be = createFakeAdmin({ signedIn: false, joinResponses: { [JOIN_KEY]: reply(200, info()) } });
    at(JOIN_PATH);
    await screen.findByText("Type");
    expect(storageIsEmpty()).toBe(true); // just viewing the link stores nothing

    await user.click(screen.getByRole("link", { name: "Register or log in" }));
    expect(await screen.findByRole("tab", { name: "Register" })).toBeInTheDocument();
    expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
    expect(be.calls(/\/api\/sales/)).toHaveLength(0);
  });
});

describe("/sales/login: sign in with an emailed code (Sales have no password)", () => {
  const SALES = "sales@example.com";
  const askForCode = async (email = SALES) => {
    await user.type(await screen.findByLabelText("Email address"), email);
    await user.click(screen.getByRole("button", { name: /Send me a code/ }));
    await screen.findByLabelText("6-digit code");
  };

  it("has an email step only: no password field, no 'set a password' or 'forgot password' link, and no way to change a password", async () => {
    createFakeAdmin({ signedIn: false });
    at("/sales/login");
    await screen.findByRole("heading", { name: "Sales log in" });
    expect(screen.queryByLabelText("Password")).not.toBeInTheDocument();
    expect(screen.queryByText(/forgot your password|first time/i)).not.toBeInTheDocument();
    expect(document.querySelector('input[type="password"]')).toBeNull();
  });

  it("asks for the email, then the 6-digit code from the email, then signs in and opens the dashboard", async () => {
    const be = createFakeAdmin({ role: "sales", signedIn: false });
    at("/sales/login");
    await askForCode();
    expect(be.calls(/POST \/api\/admin\/auth\/otp\/send/)[0].body).toEqual({ email: SALES });
    await user.type(screen.getByLabelText("6-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
    expect(await screen.findByRole("heading", { name: "Sales dashboard" })).toBeInTheDocument();
    expect(be.calls(/POST \/api\/admin\/auth\/otp\/login/)[0].body).toEqual({ email: SALES, code: "123456" });
  });

  it("never says whether the address is a Sales account: the same message for any address", async () => {
    createFakeAdmin({ signedIn: false });
    at("/sales/login");
    await askForCode("someone.else@example.com");
    expect(screen.getByText(/If someone\.else@example\.com is a Sales account, a 6-digit code was sent to it\./)).toBeInTheDocument();
  });

  it("a wrong code shows a clear message, clears the code and stays on the code step", async () => {
    createFakeAdmin({ role: "sales", signedIn: false });
    at("/sales/login");
    await askForCode();
    await user.type(screen.getByLabelText("6-digit code"), "999999");
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/That code didn't work/);
    expect(screen.getByLabelText("6-digit code")).toHaveValue("");
    expect(screen.queryByRole("heading", { name: "Sales dashboard" })).not.toBeInTheDocument();
  });

  it("checks the email and the six digits before asking the server", async () => {
    const be = createFakeAdmin({ signedIn: false });
    at("/sales/login");
    await user.click(await screen.findByRole("button", { name: /Send me a code/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter your email address.");
    expect(be.calls(/otp\/send/)).toHaveLength(0);
    await askForCode();
    await user.type(screen.getByLabelText("6-digit code"), "123");
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter the 6-digit code from your email.");
    expect(be.calls(/otp\/login/)).toHaveLength(0);
  });

  it("'Send a new code' asks the server for a new code, and 'Use a different email' returns to an empty-code email step", async () => {
    const be = createFakeAdmin({ signedIn: false });
    at("/sales/login");
    await askForCode();
    await user.click(screen.getByRole("button", { name: "Send a new code" }));
    await waitFor(() => expect(be.calls(/POST \/api\/admin\/auth\/otp\/resend/)).toHaveLength(1));
    expect(be.calls(/POST \/api\/admin\/auth\/otp\/resend/)[0].body).toEqual({ email: SALES });
    await user.click(screen.getByRole("button", { name: "Use a different email" }));
    expect(await screen.findByLabelText("Email address")).toBeInTheDocument();
    expect(screen.queryByLabelText("6-digit code")).not.toBeInTheDocument();
  });

  it("the login screen is the portal's frosted card with the logo, and is NOT inside the .admin wrapper", async () => {
    createFakeAdmin({ signedIn: false });
    const view = at("/sales");
    const heading = await screen.findByRole("heading", { name: "Sales log in" });
    expect(heading.closest("main.parent-portal > section.glass-card > .auth-content")).not.toBeNull();
    expect(heading.closest(".admin")).toBeNull();
    expect(screen.getByAltText("Young Edsplorer")).toHaveClass("brand-logo");
    expect(view.container.querySelector(".admin")).toBeNull();
    expect(screen.getByLabelText("Email address").closest(".input-wrap")).not.toBeNull();
    expect(screen.getByRole("button", { name: /Send me a code/ })).toHaveClass("primary-button");
    expect(screen.getByText("Young Edsplorer sales team only")).toHaveClass("staff-caption");
  });

  it("a signed-in person who opens the login address is sent to the panel (no loop), and signed-out visitors cannot see protected pages", async () => {
    const Here = () => <p data-testid="where">{useLocation().pathname}</p>;
    const visit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /><Here /></MemoryRouter>);
    const inBe = createFakeAdmin();
    const view = visit("/sales/login");
    expect(await screen.findByRole("heading", { name: "Sales dashboard" })).toBeInTheDocument();
    expect(screen.getByTestId("where").textContent).toBe("/sales/dashboard");
    view.unmount();
    expect(inBe.calls(/auth\/session/).length).toBeGreaterThan(0);

    const outBe = createFakeAdmin({ signedIn: false });
    // The old password pages no longer exist: they are just protected, unknown addresses.
    for (const path of ["/sales/staff", "/sales/dashboard", "/sales/password", "/sales/login/setup", "/sales/schools/x", "/sales/trips/x"]) {
      const v = visit(path);
      expect(await screen.findByRole("heading", { name: "Sales log in" }), path).toBeInTheDocument();
      expect(screen.getByTestId("where").textContent, path).toBe("/sales/login");
      v.unmount();
    }
    expect(outBe.calls(/api\/admin\/(staff|audit|schools|trips)/)).toHaveLength(0);
  });
});

describe("the frosted card has no stray line across its content", () => {
  const css = readFileSync("src/index.css", "utf8");

  it("the card's inner highlight is an inset shadow, not a pseudo-element", () => {
    // A pseudo-element once drew a stray line across the Verify OTP button. The highlight must not be one.
    expect(css).not.toMatch(/\.glass-card::(after|before)/);
    const card = css.match(/\.glass-card\s*\{([^}]*)\}/)[1];
    expect(card).not.toMatch(/overflow(-y)?:\s*(auto|scroll|hidden)/); // the PAGE scrolls; the card never clips its form
    expect(card).toMatch(/box-shadow:[^;]*inset 0 0 0 1px rgba\(255, 255, 255, 0\.5\)/);
  });

  it("no pseudo-element in the stylesheet is absolutely positioned over a scrolling card", () => {
    for (const m of css.matchAll(/([^{}]*\.(?:glass-card|auth-content|auth-form|otp-form)[^{}]*::(?:after|before)[^{}]*)\{([^}]*)\}/g)) {
      assert.fail(`pseudo-element on the card or its form: ${m[1].trim()}`);
    }
  });
});

describe("each trip keeps its own identity through the whole parent journey (/join/:school/:branch/:trip/continue)", () => {
  const Where = () => <p data-testid="where">{useLocation().pathname}</p>;
  const visit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /><Where /></MemoryRouter>);
  const where = () => screen.getByTestId("where").textContent;
  const A = { school: "alpha-school", branch: "main", trip: "jaipur-2026" };
  const B = { school: "beta-school", branch: "main", trip: "japan-2027" };
  const key = (a) => `${a.school}/${a.branch}/${a.trip}`;
  const TRIP_A = { address: A, school: "Alpha School", title: "Jaipur 2026", destination: "Jaipur", tourType: "domestic" };
  const TRIP_B = { address: B, school: "Beta School", title: "Japan 2027", destination: "Tokyo", tourType: "international" };
  const infoFor = (t, open = true) => reply(200, { school: { name: t.school }, trip: { title: t.title, destination: t.destination, tourType: t.tourType }, registrationOpen: open });

  it("two different pages resolve to their own school and trip, on the page and after 'Register or log in'", async () => {
    for (const t of [TRIP_A, TRIP_B]) {
      createFakeAdmin({ signedIn: false, joinResponses: { [key(A)]: infoFor(TRIP_A), [key(B)]: infoFor(TRIP_B) } });
      const view = visit(`/join/${key(t.address)}`);
      await screen.findByRole("link", { name: "Register or log in" });
      await user.click(screen.getByRole("link", { name: "Register or log in" }));
      expect(where()).toBe(`/join/${key(t.address)}/continue`); // no token anywhere in the address
      await screen.findByRole("tab", { name: "Register" });
      expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
      view.unmount();
    }
  });

  it("a refresh (or a new tab) on the continue address shows the same trip, with nothing kept in browser storage", async () => {
    const be = createFakeAdmin({ signedIn: false, joinResponses: { [key(B)]: infoFor(TRIP_B) } });
    const first = visit(`/join/${key(B)}/continue`);
    await screen.findByRole("tab", { name: "Register" });
    first.unmount();
    visit(`/join/${key(B)}/continue`); // reloaded
    await screen.findByRole("tab", { name: "Register" });
    expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
    expect(be.calls(new RegExp(`GET /api/join/${key(B)}`))).toHaveLength(2);
    expect(storageIsEmpty()).toBe(true);
  });

  it("a new parent registers from the trip's page and lands in that trip's form", async () => {
    const be = createFakeBackend({ join: TRIP_B });
    visit(`/join/${key(B)}`);
    await user.click(await screen.findByRole("link", { name: "Register or log in" }));
    await screen.findByRole("tab", { name: "Register" });
    expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/first name/i), "Asha");
    await user.type(screen.getByLabelText(/last name/i), "Rao");
    await user.selectOptions(screen.getByLabelText(/role/i), "Student");
    await user.type(screen.getByLabelText(/phone/i), "9876543210");
    await user.type(screen.getByLabelText(/email address/i), "new.parent@example.com");
    await user.type(screen.getByLabelText(/^password/i), PASSWORD);
    await user.click(screen.getByRole("button", { name: /Verify email|Continue/ }));
    await screen.findByRole("heading", { name: "Enter verification code" });
    await user.click(screen.getAllByLabelText(/Digit \d of 6/)[0]);
    await user.paste("482913");
    await user.click(screen.getByRole("button", { name: /Verify OTP/ }));
    // TourPicker is gone — form opens directly when tour type is fixed by the trip
    await screen.findByRole("heading", { level: 2, name: "Personal details" });
    expect(screen.queryByRole("group", { name: "Your school's trip" })).not.toBeInTheDocument();
    expect(be.calls("POST /api/registrations")[0].body.publicTrip).toEqual(B);
    expect(be.calls("POST /api/registrations")[0].body).not.toHaveProperty("joinToken");
    expect(where()).toBe(`/join/${key(B)}/continue`);
  });

  it("an existing parent logs in from the trip's page and is joined to that trip", async () => {
    const be = createFakeBackend({ join: TRIP_A, accounts: ["parent@example.com"], passwords: { "parent@example.com": PASSWORD } });
    visit(`/join/${key(A)}/continue`);
    await user.click(await screen.findByRole("tab", { name: "Login" }));
    expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
    await user.type(screen.getByLabelText(/email address/i), "parent@example.com");
    await user.type(screen.getByLabelText(/^password/i), PASSWORD);
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
    // TourPicker is gone — form opens directly when tour type is fixed by the trip
    await screen.findByRole("heading", { level: 2, name: "Personal details" });
    expect(screen.queryByRole("group", { name: "Your school's trip" })).not.toBeInTheDocument();
    expect(be.calls("POST /api/enrolments")[0].body).toEqual({ trip: A });
    expect(document.querySelector(".onboarding-context")).toBeNull();
  });

  it("an unknown, private or archived trip shows a clear message and NO registration or login form", async () => {
    const be = createFakeAdmin({ signedIn: false, joinResponses: {} }); // the server answers TRIP_NOT_FOUND for every one
    for (const path of [key(A), "alpha-school/delhi/jaipur-2026", "Bad Words/main/x"]) {
      const view = visit(`/join/${path}/continue`);
      expect(await screen.findByRole("heading", { name: "This page can't be opened" })).toBeInTheDocument();
      expect(screen.getByRole("alert")).toHaveTextContent(/isn't available/);
      expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
      expect(screen.queryByRole("tab", { name: "Login" })).not.toBeInTheDocument();
      view.unmount();
    }
    expect(be.calls(/POST/)).toHaveLength(0);
  });

  it("a trip that isn't taking registrations says so and shows no forms", async () => {
    createFakeAdmin({ signedIn: false, joinResponses: { [key(A)]: infoFor(TRIP_A, false) } });
    visit(`/join/${key(A)}/continue`);
    expect(await screen.findByText(/Registration isn't open for this trip right now/)).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
  });

  it("the parent portal's own page still works with no trip at all", async () => {
    const be = createFakeAdmin({ signedIn: false });
    visit("/parent");
    expect(await screen.findByRole("tab", { name: "Register" })).toBeInTheDocument();
    expect(screen.queryByText(/Registering for/)).not.toBeInTheDocument();
    expect(be.calls(/\/api\/join\//)).toHaveLength(0);
  });
});

describe("retired secret-token links", () => {
  const OLD = "Ab3_dEf-".repeat(5) + "xYz"; // 43 base64url characters, like the old tokens
  it.each([
    [`/join/${OLD}`],
    [`/join/${OLD}/continue`],
    [`/join/greenfield-public-school/winter-trip/${OLD}`],
    [`/join/greenfield-public-school/winter-trip/${OLD}/continue`],
  ])("%s explains the link no longer works, offers to log in, and never sends the token anywhere", async (path) => {
    const be = createFakeAdmin({ signedIn: false });
    at(path);
    expect(await screen.findByRole("heading", { name: "This older link no longer works" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Log in to continue" })).toHaveAttribute("href", "/parent/login");
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
    expect(be.calls()).toHaveLength(0);
  });
});

describe("three separate experiences: role-aware sign-in and redirects", () => {
  const Here = () => <p data-testid="where">{useLocation().pathname}</p>;
  const visit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /><Here /></MemoryRouter>);
  const where = () => screen.getByTestId("where").textContent;
  const signIn = async (email) => {
    await user.type(await screen.findByLabelText("Email address"), email);
    await user.click(screen.getByRole("button", { name: /Send me a code/ }));
    await user.type(await screen.findByLabelText("6-digit code"), "123456");
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
  };

  it("a Sales account that signs in on the Admin log in page lands on the Sales dashboard", async () => {
    createFakeAdmin({ role: "sales", signedIn: false });
    visit("/sales/login");
    await screen.findByRole("heading", { name: "Sales log in" });
    await signIn("sales@example.com");
    expect(await screen.findByRole("heading", { name: "Sales dashboard" })).toBeInTheDocument();
    expect(where()).toBe("/sales/dashboard");
  });

  it.each(["/sales", "/sales/dashboard", "/sales/schools/new", "/sales/trips/x/links"])("signed out, %s goes to the Sales log in", async (path) => {
    const be = createFakeAdmin({ signedIn: false });
    visit(path);
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
    expect(where()).toBe("/sales/login");
    expect(be.calls(/GET \/api\/admin\/(schools|trips)/)).toHaveLength(0);
  });

  it("parents have their own sign-in at /parent/login, with links to the staff portals for anyone who landed there by mistake", async () => {
    createFakeAdmin({ signedIn: false });
    visit("/parent/login");
    expect(await screen.findByRole("tab", { name: "Login", selected: true })).toBeInTheDocument();
    expect(screen.getByText(/Parent portal\. Young Edsplorer staff\?/)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sales log in" })).toHaveAttribute("href", "/sales/login");
    expect(screen.getByRole("link", { name: "Sales log in" })).toHaveAttribute("href", "/sales/login");
    expect(screen.queryByRole("navigation", { name: /portal sections/ })).not.toBeInTheDocument();
  });

  it("an old /registrations/<id> address moves to /parent/registrations/<id>", async () => {
    createFakeBackend({ signedIn: false });
    visit("/registrations/00000000-0000-4000-9000-000000000001");
    await screen.findByRole("tab", { name: "Register" });
    expect(where()).toBe("/parent/registrations/00000000-0000-4000-9000-000000000001");
  });
});


describe("entry points: / is the Sales portal, /admin the Sales portal, parents only via their own routes and trip links", () => {
  const Here = () => <p data-testid="where">{useLocation().pathname}</p>;
  const visit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes /><Here /></MemoryRouter>);
  const staffVisit = (path) => render(<MemoryRouter initialEntries={[path]}><AppRoutes target="staff" /><Here /></MemoryRouter>);
  const where = () => screen.getByTestId("where").textContent;
  const SUBMITTED = { tourType: "domestic", role: "student", status: "submitted", data: { fullName: "Asha Rao" }, currentSection: "review", version: 4, updatedAt: "2026-10-01T00:00:00.000Z", submittedAt: "2026-10-01T00:00:00.000Z" };
  const TRIP = { address: { school: "sunrise-academy", branch: "main", trip: "shimla" }, school: "Sunrise Academy", title: "Shimla", destination: "Himachal Pradesh", tourType: "domestic" };

  it("1. / in a fresh browser shows the Sales log in, never the parent form", async () => {
    const be = createFakeAdmin({ signedIn: false });
    staffVisit("/");
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
    expect(where()).toBe("/sales/login");
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
    expect(be.calls(/\/api\/(auth\/session|onboarding|enrolments)/)).toHaveLength(0); // the parent session is not even looked at
  });

  it("2. / with a Sales session shows the Sales dashboard", async () => {
    createFakeAdmin({ role: "sales" });
    staffVisit("/");
    expect(await screen.findByRole("heading", { name: "Sales dashboard" })).toBeInTheDocument();
    expect(where()).toBe("/sales/dashboard");
  });

  it("3. / with a parent session (and a submitted registration) shows the Sales log in, never the parent's registration", async () => {
    const be = createFakeBackend({ signedIn: true, form: SUBMITTED });
    be.queue("GET /api/admin/auth/session", apiError(401, "UNAUTHENTICATED")); // no staff session
    staffVisit("/");
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Registration submitted" })).not.toBeInTheDocument();
    expect(screen.queryByText("Asha Rao")).not.toBeInTheDocument();
    expect(be.calls("GET /api/onboarding")).toHaveLength(0);
    expect(be.calls("GET /api/enrolments/resume")).toHaveLength(0);
    // and no general parent entry point on the staff log in (parents use their trip link)
    expect(screen.queryByRole("link", { name: /Parent/ })).not.toBeInTheDocument();
  });

  it("4. /admin signed out shows the Admin log in", async () => {
    createFakeAdmin({ signedIn: false });
    visit("/sales");
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
    expect(where()).toBe("/sales/login");
  });

  it("5. /admin signed in as Admin shows the Admin dashboard", async () => {
    createFakeAdmin({ role: "sales" });
    visit("/sales");
    expect(await screen.findByRole("heading", { name: "Sales dashboard" })).toBeInTheDocument();
    expect(where()).toBe("/sales/dashboard");
  });

  it("6. /sales/login shows the Sales log in", async () => {
    createFakeAdmin({ signedIn: false });
    visit("/sales/login");
    expect(await screen.findByRole("heading", { name: "Sales log in" })).toBeInTheDocument();
  });

  it("7. a trip registration link opens that school's and trip's parent registration", async () => {
    const be = createFakeBackend({ join: TRIP });
    visit("/join/sunrise-academy/main/shimla");
    await screen.findByRole("link", { name: "Register or log in" });
    expect(screen.getByText("Shimla", { selector: "dd" })).toBeInTheDocument();
    await user.click(screen.getByRole("link", { name: "Register or log in" }));
    await screen.findByRole("tab", { name: "Register" });
    expect(screen.queryByText(/Registering for|Logging in for/)).not.toBeInTheDocument();
    expect(where()).toBe("/join/sunrise-academy/main/shimla/continue");
    expect(be.calls(/\/api\/admin\//)).toHaveLength(0);
  });

  it("8. signing in as a parent from a trip link stays on that trip and joins THAT trip", async () => {
    const be = createFakeBackend({ join: TRIP, accounts: ["parent@example.com"], passwords: { "parent@example.com": PASSWORD } });
    visit("/join/sunrise-academy/main/shimla/continue");
    await user.click(await screen.findByRole("tab", { name: "Login" }));
    await user.type(screen.getByLabelText(/email address/i), "parent@example.com");
    await user.type(screen.getByLabelText(/^password/i), PASSWORD);
    await user.click(screen.getByRole("button", { name: /^Log in/ }));
    // TourPicker is gone — form opens directly when tour type is fixed by the trip
    await screen.findByRole("heading", { level: 2, name: "Personal details" });
    expect(screen.queryByRole("group", { name: "Your school's trip" })).not.toBeInTheDocument();
    expect(be.calls("POST /api/enrolments")[0].body).toEqual({ trip: TRIP.address });
    expect(where()).toBe("/join/sunrise-academy/main/shimla/continue");
  });

  it("parents have their own portal at /parent and /parent/login (where a signed-in parent's registration opens)", async () => {
    const be = createFakeBackend({ signedIn: true, form: SUBMITTED });
    const v = visit("/parent");
    expect(await screen.findByRole("heading", { name: "Registration submitted" })).toBeInTheDocument();
    v.unmount();
    createFakeBackend({ signedIn: false });
    visit("/parent/login");
    expect(await screen.findByRole("tab", { name: "Login", selected: true })).toBeInTheDocument();
    expect(be.calls(/\/api\/admin\//)).toHaveLength(0);
  });

  it("links for parents never point at the Sales homepage: 'Log in to continue' and old /registrations go to the parent portal", async () => {
    createFakeAdmin({ signedIn: false });
    const v = visit("/join/no-such-school/main/no-trip");
    expect(await screen.findByRole("link", { name: "Log in to continue" })).toHaveAttribute("href", "/parent/login");
    v.unmount();
    const v2 = visit("/join/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAa_");
    expect(await screen.findByRole("link", { name: "Log in to continue" })).toHaveAttribute("href", "/parent/login");
    v2.unmount();
    createFakeBackend({ signedIn: false });
    visit("/registrations");
    await screen.findByRole("tab", { name: "Register" });
    expect(where()).toBe("/parent");
  });

  it("an unknown address shows 'Page not found' (not the parent portal) with links to each portal", async () => {
    createFakeAdmin({ signedIn: false });
    visit("/something/else");
    expect(await screen.findByRole("heading", { name: "Page not found" })).toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Register" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Sales portal" })).toHaveAttribute("href", "/sales");
    expect(screen.getByRole("link", { name: "Sales portal" })).toHaveAttribute("href", "/sales");
    expect(screen.getByRole("link", { name: "Parent log in" })).toHaveAttribute("href", "/parent/login");
  });
});

describe("presentation clean-up (Sales and Admin)", () => {
  it("the dashboard has no 'Signed in as' line; who is signed in stays in the header", async () => {
    createFakeAdmin({ role: "sales" });
    at("/sales/dashboard");
    await screen.findByRole("heading", { name: "Sales dashboard" });
    expect(screen.queryByText(/Signed in as/)).not.toBeInTheDocument();
    expect(within(screen.getByRole("group", { name: "Your account" })).getByText("Sam Sales")).toBeInTheDocument();
  });

  it("the staff header shows the official Young Edsplorer logo file (the same one as the sign-in screens)", async () => {
    createFakeAdmin({ role: "sales" });
    at("/sales/dashboard");
    await screen.findByRole("heading", { name: "Sales dashboard" });
    const logo = within(screen.getByRole("banner")).getByAltText("Young Edsplorer");
    expect(logo).toHaveAttribute("src", "/company_logo.png");
    expect(logo).toHaveAttribute("width", "1487"); // its real proportions, so the browser never distorts it
    expect(logo).toHaveAttribute("height", "455");
  });
});
