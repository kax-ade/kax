import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import { takeSearchIntent, resetSearchIntent } from "../search/intent.js";
import { createSessionStore } from "../store/store.js";
import type { ConnectionState } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { navBlocked, WorkspaceNav } from "./WorkspaceNav.js";
import {
  resetWorkspacePage,
  selectWorkspaceSettingsSection,
  useWorkspaceRoute,
} from "./workspacePages/route.js";

/** The route is module state, so a leaked open page from one case would decide the next one. */
beforeEach(() => {
  resetWorkspacePage();
  resetSearchIntent();
});

/**
 * Reads the route back the way the host does, so a passing case implies a page would render. The
 * settings page's section rides along after a `#`, because Members is one of them now.
 */
function Probe() {
  const route = useWorkspaceRoute();
  const section = route?.page === "settings" && route.section ? `#${route.section}` : "";
  return <span data-testid="page">{route ? `${route.page}${section}` : "none"}</span>;
}

/**
 * The nav reads the store now, because the four rows go inert while a local workspace is not
 * connected - see {@link navBlocked}. The default is a connected one, which is every pre-existing
 * case's assumption.
 */
function mount(connection: ConnectionState = "connected") {
  const store = createSessionStore();
  store.getState().setConnection(connection);
  return render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      <WorkspaceNav />
      <Probe />
    </AppProvider>,
  );
}

const page = () => screen.getByTestId("page").textContent;

describe("WorkspaceNav", () => {
  it("offers exactly the five pages, in reading order", () => {
    mount();
    const nav = screen.getByLabelText("workspace");
    // `Archived` is last deliberately: it is where conversations *went*, so it reads after the
    // places a reader goes to do something.
    expect([...nav.querySelectorAll("button")].map((row) => row.textContent)).toEqual([
      "Search",
      "Plugin Store",
      "Settings",
      "Members",
      "Archived",
    ]);
  });

  it.each([
    ["Search", "search"],
    ["Plugin Store", "plugins"],
    ["Settings", "settings"],
    // Not a page of its own any more: the settings page, opened on its Members section.
    ["Members", "settings#members"],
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
    expect(page()).toBe("settings#members");
    await user.click(members);

    expect(page()).toBe("none");
    expect(screen.queryByRole("button", { current: "page" })).toBeNull();
  });

  it("moves between pages rather than stacking them", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    await user.click(screen.getByRole("button", { name: "Members" }));

    expect(page()).toBe("settings#members");
    expect(screen.getAllByRole("button", { current: "page" })).toHaveLength(1);
  });

  /*
   * Settings and Members are one page, so the second press of *Settings* while Members is showing is
   * not "the current row pressed again" - it is a request for the other half of the page. A nav that
   * compared pages alone would close the page it was asked to switch.
   */
  it("switches from Members to the rest of the settings page rather than closing it", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Members" }));
    await user.click(screen.getByRole("button", { name: "Settings" }));

    expect(page()).toBe("settings");
    expect(screen.getByRole("button", { current: "page" }).textContent).toBe("Settings");
  });

  /*
   * The page's rail reports where the reader went, and the mark follows it: a reader who opened
   * Settings and clicked down to Members is on Members, and the row saying "you are here" has to
   * agree with the rail beside it. Pressing that row then closes, like any current row.
   */
  it("moves its mark to Members when the settings page's rail goes there", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Settings" }));
    act(() => selectWorkspaceSettingsSection("members"));

    expect(screen.getByRole("button", { current: "page" }).textContent).toBe("Members");
    await user.click(screen.getByRole("button", { name: "Members" }));
    expect(page()).toBe("none");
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

  /**
   * The engine gate (design 2026-09-06 §D6). All four rows open a page that needs a connection to
   * answer, so with none they are four ways to get lost while the one thing that matters is on the
   * home page behind them.
   */
  describe("while a local workspace is not connected", () => {
    it("refuses the rows reachably rather than removing them from the focus order", async () => {
      mount("error");
      const search = screen.getByRole("button", { name: "Search" });

      // `aria-disabled`, not `disabled`: a native disabled button leaves the tab order, which puts
      // the `title` explaining why out of reach of exactly the readers who cannot see the grey.
      expect(search.getAttribute("aria-disabled")).toBe("true");
      expect((search as HTMLButtonElement).disabled).toBe(false);
      expect(search.getAttribute("title")).toBe("Not available until the engine is running");

      // And the guard is real: `aria-disabled` stops no click on its own.
      await userEvent.setup().click(search);
      expect(screen.getByTestId("page").textContent).toBe("none");
      expect(takeSearchIntent()).toBeUndefined();
    });

    it("comes back the moment the connection does", async () => {
      mount("connected");
      const search = screen.getByRole("button", { name: "Search" });
      expect(search.getAttribute("aria-disabled")).toBeNull();
      await userEvent.setup().click(search);
      expect(screen.getByTestId("page").textContent).toBe("search");
    });
  });
});

describe("navBlocked", () => {
  it("blocks a local context that is not connected, and nothing else", () => {
    expect(navBlocked("local", "error")).toBe(true);
    expect(navBlocked("local", "disconnected")).toBe(true);
    expect(navBlocked("local", "connecting")).toBe(true);
    // Including `reconnecting`: a page opened there asks a socket that is not present and reports
    // the emptiness as an answer.
    expect(navBlocked("local", "reconnecting")).toBe(true);
    expect(navBlocked("local", "connected")).toBe(false);
    // A relay workspace's pages work whether or not *this* box has an engine, so disabling them
    // over a local daemon would be a refusal with no reason behind it.
    expect(navBlocked("relay", "error")).toBe(false);
    expect(navBlocked(undefined, "error")).toBe(false);
  });

  /**
   * The regression that made this read the connection instead of the daemon probe.
   *
   * The first cut asked `useLocalDaemonControls().status`, which is the app's probe of a **local
   * process** and only settles where there is a Tauri host to run `cadre daemon status`. Served
   * from a plain browser against a real, healthy daemon it never settles, so every row went inert
   * over a working connection - `plugin-real-daemon.spec.ts` spent five minutes trying to click
   * Plugin Store. Nothing about the connection depends on that probe, which is the whole point.
   */
  it("does not depend on a local process probe the browser build cannot run", () => {
    expect(navBlocked("local", "connected")).toBe(false);
  });
});
