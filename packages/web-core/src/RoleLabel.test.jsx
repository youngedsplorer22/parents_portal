import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import AppRoutes from "./AppRoutes.jsx";
import { createFakeAdmin } from "./test/fakeAdmin.js";
import { reply } from "./test/helpers.js";
import { preloadRouteChunks } from "./test/routeChunks.js";

// The registration role list says "Team Lead". What is sent to the server, validated there and stored stays "Team Leader" / team_leader.
beforeAll(preloadRouteChunks, 60_000);
afterEach(() => vi.unstubAllGlobals());

const KEY = "greenfield-public-school/kolkata/winter";
const open = async () => {
  createFakeAdmin({
    signedIn: false,
    joinResponses: { [KEY]: reply(200, { school: { name: "Greenfield Public School", branch: "Kolkata" }, trip: { title: "Trip", destination: "Manali", tourType: "domestic" }, registrationOpen: true }) },
  });
  render(<MemoryRouter initialEntries={[`/join/${KEY}/continue`]}><AppRoutes /></MemoryRouter>);
  await screen.findByRole("tab", { name: "Register" });
};

describe("registration role list", () => {
  it("shows Student, Teacher and Team Lead, and never the old 'Team Leader' text", async () => {
    await open();
    const select = screen.getByLabelText(/role/i);
    const names = [...select.querySelectorAll("option")].map((o) => o.textContent).filter((t) => !/select|choose/i.test(t));
    expect(names).toEqual(["Student", "Teacher", "Team Lead"]);
    expect(screen.queryByRole("option", { name: "Team Leader" })).not.toBeInTheDocument();
  });

  it("the Team Lead option still carries the value the server validates", async () => {
    await open();
    const option = screen.getByRole("option", { name: "Team Lead" });
    expect(option).toHaveAttribute("value", "Team Leader");
    await userEvent.setup().selectOptions(screen.getByLabelText(/role/i), "Team Leader");
    expect(screen.getByLabelText(/role/i)).toHaveValue("Team Leader");
  });
});
