import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { takeSearchIntent, resetSearchIntent } from "../search/intent.js";
import { WorkspaceNav } from "./WorkspaceNav.js";
import { resetWorkspacePage, useWorkspacePage } from "./workspacePages/route.js";

/** The route is module state, so a leaked open page from one case would decide the next one. */
beforeEach(() => {
  resetWorkspacePage();
  resetSearchIntent();
});

/** Reads the route back the way the host does, so a passing case implies a page would render. */
function Probe() {
  const page = useWorkspacePage();
  return <span data-testid="page">{page ?? "none"}</span>;
}

function mount() {
  return render(
    <>
      <WorkspaceNav />
      <Probe />
    </>,
  );
}

const page = () => screen.getByTestId("page").textContent;

describe("WorkspaceNav", () => {
  it("offers exactly the four pages, in reading order", () => {
    mount();
    const nav = screen.getByLabelText("workspace");
    expect([...nav.querySelectorAll("button")].map((row) => row.textContent)).toEqual([
      "Search",
      "Plugin Store",
      "Settings",
      "Members",
    ]);
  });

  it.each([
    ["Search", "search"],
    ["Plugin Store", "plugins"],
    ["Settings", "settings"],
    ["Members", "members"],
  ])("opens the %s page and marks its row as current", async (label, id) => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: label }));

    expect(page()).toBe(id);
    // `aria-current="page"` and not a class check: the class is a colour, this is the statement a
    // screen reader makes about where you are.
    expect(screen.getByRole("button", { current: "page" }).textContent).toBe(label);
  });

  it("closes the page when the row that is already current is pressed again", async () => {
    mount();
    const user = userEvent.setup();
    const members = screen.getByRole("button", { name: "Members" });

    await user.click(members);
    expect(page()).toBe("members");
    await user.click(members);

    expect(page()).toBe("none");
    expect(screen.queryByRole("button", { current: "page" })).toBeNull();
  });

  it("moves between pages rather than stacking them", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Members" }));

    expect(page()).toBe("members");
    expect(screen.getAllByRole("button", { current: "page" })).toHaveLength(1);
  });

  /*
   * Opening Search has to leave the caret in the query box, the same as `Ctrl+Shift+F` does -
   * otherwise the row puts a page on screen and the user's next keystroke goes nowhere.
   *
   * `run: false` is the other half: an empty query is not a search, so the page must come up ready
   * to type in rather than reporting that nothing was found.
   */
  it("asks for focus in the query box when it opens Search", async () => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Search" }));

    expect(takeSearchIntent()).toEqual({ query: "", run: false });
  });

  /** Closing Search is not a request to focus anything: there is no box left to focus. */
  it("publishes no intent when Search is pressed shut, or when another page opens", async () => {
    mount();
    const user = userEvent.setup();
    const search = screen.getByRole("button", { name: "Search" });

    await user.click(search);
    takeSearchIntent();
    await user.click(search);
    expect(takeSearchIntent()).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Members" }));
    expect(takeSearchIntent()).toBeUndefined();
  });
});
