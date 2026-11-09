import { act, render, screen } from "@testing-library/react";
import { getMachineSettingsDialog, resetMachineSettingsDialog, useMachineSettingsDialog } from "./machine/machineSettingsDialogStore.js";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { AppProvider } from "../react/context.js";
import { takeSearchIntent, resetSearchIntent } from "../search/intent.js";
import { createSessionStore } from "../store/store.js";
import type { ConnectionState } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { navBlocked, SearchButton, WorkspaceNav } from "./WorkspaceNav.js";
import {
  getWorkspaceDialog,
  getWorkspaceRoute,
  openMachineSettings,
  resetWorkspacePage,
  useWorkspaceDialog,
  useWorkspaceRoute,
} from "./workspacePages/route.js";

/** The route is module state, so a leaked open page from one case would decide the next one. */
beforeEach(() => {
  resetWorkspacePage();
  resetMachineSettingsDialog();
  resetSearchIntent();
});

/**
 * Reads the route back the way the host does, so a passing case implies a page would render. The
 * settings page's section rides along after a `#`, because Members is one of them now. Machine
 * settings is a dialog over the page (owner, 2026-10-20), so while it is open the probe says
 * `machine`, whatever page sits underneath; Search, the Plugin Store and Archived are dialogs too
 * (owner, 2026-10-28), and say their own names the same way.
 */
function Probe() {
  const route = useWorkspaceRoute();
  const dialog = useMachineSettingsDialog();
  const open = useWorkspaceDialog();
  const section = route?.page === "settings" && route.section ? `#${route.section}` : "";
  const shown = dialog !== undefined ? "machine" : open ? open.page : route ? `${route.page}${section}` : "none";
  return <span data-testid="page">{shown}</span>;
}

/**
 * The nav reads the store now, because the four rows go inert while a local workspace is not
 * connected - see {@link navBlocked}. The default is a connected one, which is every pre-existing
 * case's assumption.
 */
function mount(connection: ConnectionState = "connected", withMachine = true) {
  return mountWith(withMachine, connection).view;
}

/** {@link mount}, with the store handed back for a case that changes it after the first render. */
function mountWith(withMachine: boolean, connection: ConnectionState = "connected") {
  const store = createSessionStore();
  store.getState().setConnection(connection);
  // A machine for Machine settings to open; New chat's no-machine case passes `false`.
  if (withMachine) {
    store.getState().setMachines([{ machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-10-19" }]);
    store.getState().setActiveMachineId("m-1");
  }
  const view = render(
    <AppProvider value={{ store, controller: {} as Controller }}>
      {/* The icon beside the machine switcher, which is where Search went. */}
      <SearchButton />
      <WorkspaceNav />
      <Probe />
    </AppProvider>,
  );
  return { store, view };
}

const page = () => screen.getByTestId("page").textContent;

describe("WorkspaceNav", () => {
  it("offers New chat, then exactly the three places, in reading order", () => {
    mount();
    const nav = screen.getByLabelText("workspace");
    // New chat first: it is the one row that *starts* something rather than going somewhere, and it
    // replaced the `+` beside the machine switcher directly above it. `Archived` is last
    // deliberately: it is where conversations *went*, so it reads after the places a reader goes to
    // do something. Workspace settings is not here: the machine switcher's menu opens it, and Members is
    // a rail entry inside it. The accessible name is read for New chat because it carries the
    // machine; the pages are named by their text. Search is not a row: it is the icon beside the
    // machine switcher (owner, 2026-10-28).
    expect([...nav.querySelectorAll("button")].map((row) => row.getAttribute("aria-label") ?? row.textContent)).toEqual([
      "new chat on Studio",
      "Plugin Store",
      "Machine settings",
      "Archived",
    ]);
  });

  /*
    With no machine in the roster there is nowhere to start a chat, and the row says so reachably:
    `aria-disabled` rather than `disabled`, so it stays in the focus order with its reason as its
    description, and the click is guarded because `aria-disabled` stops nothing on its own.
  */
  it("refuses New chat, reachably, when there is no machine to start one on", async () => {
    const user = userEvent.setup();
    const { container } = mount("connected", false);
    const row = screen.getByRole("button", { name: "New chat" });
    expect((row as HTMLButtonElement).disabled).toBe(false);
    expect(row.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(row.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("No machine to start a chat on");
    await user.click(row);
    expect(container.ownerDocument.querySelector("[data-testid='page']")?.textContent).toBe("none");
  });

  it.each([
    ["Plugin Store", "plugins"],
    ["Archived", "archived"],
    ["Machine settings", "machine"],
  ])("opens the %s dialog and marks its row as current", async (label, id) => {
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
    const settings = screen.getByRole("button", { name: "Machine settings" });

    await user.click(settings);
    expect(page()).toBe("machine");
    await user.click(settings);

    expect(page()).toBe("none");
    expect(screen.queryByRole("button", { current: "page" })).toBeNull();
  });

  it("opens Search from the icon, as a dialog", async () => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Search" }));
    expect(page()).toBe("search");
    expect(getWorkspaceRoute()).toBeUndefined();
  });

  it("moves between dialogs rather than stacking them", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.click(screen.getByRole("button", { name: "Plugin Store" }));

    expect(page()).toBe("plugins");
    expect(screen.getAllByRole("button", { current: "page" })).toHaveLength(1);
  });

  /** Machine settings is a dialog of its own: it opens over Search, which is still there when it closes. */
  it("opens Machine settings over the Search dialog rather than in place of it", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Search" }));
    await user.click(screen.getByRole("button", { name: "Machine settings" }));

    expect(getMachineSettingsDialog()).toMatchObject({ machineId: "m-1" });
    expect(getWorkspaceDialog()?.page).toBe("search");
  });

  /*
   * The row is **Machine settings**: it opens the switcher's machine, never workspace settings,
   * which the switcher's menu alone offers.
   */
  it("opens the selected machine's settings, not workspace settings", async () => {
    mount();
    await userEvent.setup().click(screen.getByRole("button", { name: "Machine settings" }));
    expect(getMachineSettingsDialog()).toMatchObject({ machineId: "m-1", machineName: "Studio" });
    // A dialog, not a page: the editor area keeps what it showed.
    expect(getWorkspaceRoute()).toBeUndefined();
  });

  /*
   * Another machine's settings, opened from elsewhere, is not this row's page: the row stays
   * unmarked, and one press opens the switcher's machine rather than closing the other page.
   */
  it("is not marked by another machine's settings, and one press opens its own", async () => {
    mount();
    act(() => openMachineSettings({ machineId: "m-2", machineName: "Laptop", section: "general" }));
    const row = screen.getByRole("button", { name: "Machine settings" });
    expect(row.getAttribute("aria-current")).toBeNull();
    await userEvent.setup().click(row);
    expect(getMachineSettingsDialog()).toMatchObject({ machineId: "m-1" });
  });

  /** With no machine, the row is refused with a reason rather than silently doing nothing. */
  it("refuses Machine settings, reachably, when there is no machine", async () => {
    mount("connected", false);
    const row = screen.getByRole("button", { name: "Machine settings" });
    expect(row.getAttribute("aria-disabled")).toBe("true");
    const reason = document.getElementById(row.getAttribute("aria-describedby") ?? "");
    expect(reason?.textContent).toBe("No machine to open settings for");
    await userEvent.setup().click(row);
    expect(page()).toBe("none");
  });

  /**
   * A machine only a session names is in the switcher but not in the roster, so it has no settings
   * page to open: refused with the same sentence New chat gives for it.
   */
  it("refuses Machine settings for a machine only a session names", async () => {
    const { store } = mountWith(false);
    act(() => {
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [{
          sessionId: "s-ghost", machineId: "m-gone", vendor: "claude", cwd: "C:/work/cadre", name: "",
          status: "running", startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive" as const,
        }],
      } as never);
      store.getState().setActiveMachineId("m-gone");
    });
    const row = screen.getByRole("button", { name: "Machine settings" });
    expect(row.getAttribute("aria-disabled")).toBe("true");
    expect(document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent)
      .toBe("m-gone is not in this workspace's machine list");
    await userEvent.setup().click(row);
    expect(page()).toBe("none");
  });

  /** With no engine and no machine, the engine is what to fix first, so its reason is the one given. */
  it("gives the engine's reason before the missing machine's", () => {
    mount("error", false);
    const row = screen.getByRole("button", { name: "Machine settings" });
    expect(document.getElementById(row.getAttribute("aria-describedby") ?? "")?.textContent)
      .toBe("Not available until the engine is running");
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

  /** Another dialog is not a request to focus the query box: there is no box to focus. */
  it("publishes no intent when another dialog opens", async () => {
    mount();
    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: "Plugin Store" }));
    expect(takeSearchIntent()).toBeUndefined();

    await user.click(screen.getByRole("button", { name: "Machine settings" }));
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
      // the reason explaining why out of reach of exactly the readers who cannot see the grey. The
      // reason is the row's description, and its tooltip for the eye.
      expect(search.getAttribute("aria-disabled")).toBe("true");
      expect((search as HTMLButtonElement).disabled).toBe(false);
      expect(document.getElementById(search.getAttribute("aria-describedby") ?? "")?.textContent)
        .toBe("Not available until the engine is running");
      act(() => search.focus());
      expect(screen.getByRole("tooltip").textContent).toBe("Not available until the engine is running");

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
