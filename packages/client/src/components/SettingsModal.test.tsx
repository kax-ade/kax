import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { normalizeSection, SettingsModal, type SettingsSection } from "./SettingsModal.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller, MachineNameSnapshot } from "../store/controller.js";

const noop = () => ({}) as unknown as Controller;

function renderModal(open: boolean, onClose = vi.fn()) {
  const store = createSessionStore();
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <SettingsModal open={open} onClose={onClose} />
    </AppProvider>,
  );
  return { onClose };
}

const NAME: MachineNameSnapshot = { name: null, hostname: "DESKTOP-4K7QH2", version: "v1" };

/**
 * The dialog with a local machine to be about: the local roster's one row, which is what This
 * machine's sections address. `"local"` is the seed id a daemon carries until `daemon.info.result`
 * states a real one, and both are addressable.
 */
function renderWithLocalMachine(overrides: Partial<Controller> = {}, initialSection?: SettingsSection) {
  const store = createSessionStore();
  store.getState().setMachines([
    { machineId: "local", name: "This machine", online: true, capabilities: [], lastSeenAt: "2026-08-21T00:00:00.000Z" },
  ], "local");
  const controller = {
    readMachineName: vi.fn(async () => NAME),
    writeMachineName: vi.fn(async () => NAME),
    readMachineNode: vi.fn(async () => ({
      resolution: { node: null, configured: null, system: null, systemError: null, managed: null, managedVersion: "22.12.0", minimumMajor: 22 },
      version: "v0",
      installing: false,
    })),
    readMachineProviders: vi.fn(async () => ({ providers: [], models: [], harvest: [], modelVersions: [], providerVersions: [], modelDefaults: [] })),
    ...overrides,
  } as unknown as Controller;
  render(
    <AppProvider value={{ store, controller }}>
      <SettingsModal open onClose={vi.fn()} {...(initialSection === undefined ? {} : { initialSection })} />
    </AppProvider>,
  );
  return controller;
}

/** The section the rail is currently highlighting, or `null` while the dialog is closed. */
function shownSection(): string | null {
  if (document.querySelector("[aria-label='close settings']") === null) return null;
  return document.querySelector("[aria-label='settings sections'] [aria-current='page']")?.textContent ?? "(none)";
}


describe("SettingsModal", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to General, lists it before Engine, and switches pages via the rail", () => {
    renderModal(true);
    expect(shownSection()).toBe("General");
    expect(screen.queryByLabelText("daemon url")).toBeNull();
    /*
      The group leads the rail, for the reason Connection led it before: it is where a fresh install
      has something to do. "This machine" itself is **not** in this list -- it is a heading rather
      than a destination, exactly as the machine page's Providers group is, because the parent has
      nothing of its own to show.

      Its children are General, Engine, then **this machine's own sections** -- the same Providers
      and Node.js the machine page draws, from the same list (design 2026-09-07 §D1/§D4). Permissions
      and View are not among them: one is the relay's, the other this window's, and the dialog says
      "this machine's configuration".
    */
    const rail = [...document.querySelectorAll("[aria-label='settings sections'] button")].map((b) => b.textContent);
    // Gemini carries its Experimental chip inside the row (#752), so the row's text includes it.
    expect(rail).toEqual(["General", "Daemon", "Node runtime", "Claude", "Codex", "Gemini Experimental", "Prompt enhancement", "Appearance", "Notifications", "Keybindings", "Account", "Experiments", "About"]);
    expect(screen.getByText("This machine").tagName).not.toBe("BUTTON");
    expect(screen.getByText("Agents").tagName).not.toBe("BUTTON");
    // And the grouped pages are announced as a group, so the nesting is not only visual.
    const group = document.querySelector("[aria-label='settings sections'] [role='group']");
    expect([...(group?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(["General", "Daemon", "Node runtime", "Claude", "Codex", "Gemini Experimental", "Prompt enhancement"]);

    fireEvent.click(screen.getByRole("button", { name: "Daemon" }));
    expect(screen.getByLabelText("daemon url")).toBeDefined();

    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByLabelText("theme")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Experiments" }));
    expect(screen.getByRole("switch", { name: "turn lock experiment" })).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(screen.getByText("CADRE")).toBeDefined();
  });

  /** The person's name is gone (design 2026-09-06 D4): it set an identity nobody reads. */
  // One rail recipe for all three settings surfaces: the selected row steps out of the accent rail
  // to the window surface. This dialog used to draw it accent-on-accent, unlike its two siblings.
  it("marks the selected rail row with the shared rail state", () => {
    renderModal(true);
    const current = document.querySelector("[aria-label='settings sections'] [aria-current='page']");
    expect(current?.className).toContain("bg-background");
  });

  it("offers no display-name field anywhere in the dialog", () => {
    renderModal(true);
    expect(screen.queryByLabelText("display name")).toBeNull();
    for (const name of ["General", "Claude", "Node runtime", "Appearance", "Keybindings", "Account", "About"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.queryByLabelText("display name")).toBeNull();
    }
  });

  /**
   * The dialog is opened by the app itself on the daemon routes (`openSettings("connection")`), and
   * this component stays mounted while closed - so the section arrives as a prop change rather than
   * at mount, and is followed during render rather than in an effect. `App.test.tsx` holds the
   * frame-level guarantee that buys (the section is never committed wrong); this holds the two
   * halves of the state rule that the render-phase update has to keep working.
   *
   * Following the prop while already open is why the fix is not simply a remount on open: the rail
   * and the daemon panel both route into a dialog that may already be up. Keeping the rail's choice
   * across an unrelated re-render is the other direction, and the reason the switch is keyed to the
   * prop *changing*.
   */
  it("follows a section change while it is already open, and otherwise keeps the rail's choice", () => {
    const store = createSessionStore();
    const view = (open: boolean, section: SettingsSection) => (
      <AppProvider value={{ store, controller: noop() }}>
        <SettingsModal open={open} initialSection={section} onClose={vi.fn()} />
      </AppProvider>
    );
    const { rerender } = render(view(true, "appearance"));
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(shownSection()).toBe("About");
    // A re-render that changes nothing must not drag the user back to `initialSection`.
    rerender(view(true, "appearance"));
    expect(shownSection()).toBe("About");
    rerender(view(true, "connection"));
    expect(shownSection()).toBe("Daemon");

    // And a reopen starts where the caller asked *even when it asks for the same section as last
    // time*: it is `open` changing that re-arms this, which is why both halves are remembered.
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    rerender(view(false, "connection"));
    expect(shownSection()).toBeNull();
    rerender(view(true, "connection"));
    expect(shownSection()).toBe("Daemon");
  });

  it("reaches the Account section, which is where recovery lives", () => {
    // The section's own behaviour is AccountSettings.test.tsx's; what this owns is that the nav entry
    // exists and renders it, because a section unreachable from the rail is a feature nobody can use.
    renderModal(true);
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    // Remote workspaces are off by default, so what it renders is the local profile alone.
    expect(screen.getByRole("textbox", { name: "Display name" })).toBeDefined();
    expect(screen.queryByText(/No servers joined/)).toBeNull();
  });

  /**
   * A rail entry must never open onto a header and a close button.
   *
   * With no local machine on the roster (the web build, a daemon that has not connected) This
   * machine's sections have nothing to be about. Rendering nothing there was an apparently broken
   * destination the moment Node.js became a page of its own, raised by an independent review; the
   * same sentence now covers every section under the heading.
   */
  it("says why a This machine page is empty rather than showing an empty page", () => {
    renderModal(true);
    for (const name of ["Node runtime", "General", "Claude"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(shownSection()).toBe(name);
      expect(screen.getByText(/no daemon on this machine/)).toBeDefined();
      // And it points at the page that fixes it, which is the one next to it in the rail.
      expect(screen.getByText(/Start one under Daemon/)).toBeDefined();
    }
  });

  /**
   * **The sections are the machine page's, for this box** (design 2026-09-07). General carries the
   * daemon's default name -- which used to be a field of the Engine page, addressed at this box by a
   * component of its own -- and the write goes to the *local machine's* id through the same command
   * the machine page uses for any other machine.
   */
  it("edits this machine's own name from General, through the machine command", async () => {
    const controller = renderWithLocalMachine();
    fireEvent.click(screen.getByRole("button", { name: "General" }));
    const field = (await screen.findByLabelText("default machine name")) as HTMLInputElement;
    expect(field.placeholder).toBe("DESKTOP-4K7QH2");
    expect(controller.readMachineName).toHaveBeenCalledWith("local");
    // The crumb names the scope, as the machine page's Providers header does.
    expect(screen.getByText("This machine › General")).toBeDefined();
    expect(document.querySelector("#machine-folders-heading")).toBeNull();
    expect(screen.queryByRole("button", { name: "Browse…" })).toBeNull();

    fireEvent.change(field, { target: { value: "build box" } });
    fireEvent.click(screen.getByLabelText("save default machine name"));
    await waitFor(() => { expect(controller.writeMachineName).toHaveBeenCalledWith("local", "build box", "v1"); });
  });

  it("opens one agent's Providers page for this machine, and asks the machine once across the three", async () => {
    const controller = renderWithLocalMachine();
    fireEvent.click(screen.getByRole("button", { name: "Codex" }));
    expect(shownSection()).toBe("Codex");
    expect(screen.getByText("This machine › Agents › Codex")).toBeDefined();
    expect(await screen.findByLabelText("how Codex sessions authenticate")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Gemini Experimental" }));
    fireEvent.click(screen.getByRole("button", { name: "Claude" }));
    expect(await screen.findByLabelText("how Claude sessions authenticate")).toBeDefined();
    // One element for the group, so one read -- the rule `MachineSettingsPage` keeps, kept here.
    expect((controller.readMachineProviders as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });

  it("renders the Node.js section for the local machine", async () => {
    const controller = renderWithLocalMachine({}, "node");
    expect(shownSection()).toBe("Node runtime");
    expect(await screen.findByTestId("node-runtime-settings")).toBeDefined();
    expect(controller.readMachineNode).toHaveBeenCalledWith("local");
  });

  it("invokes onClose from the close button", () => {
    const { onClose } = renderModal(true);
    fireEvent.click(screen.getByLabelText("close settings"));
    expect(onClose).toHaveBeenCalled();
  });
});

/**
 * The compatibility seam (design 2026-09-06 §3).
 *
 * Four call sites ask for `"connection"` — `AppShell`'s three daemon routes, the machine page's
 * General section, and the local home page — and every one means "take me to the daemon". Deleting
 * the value would have turned one rename into five edits and a type error at each; this is the one
 * function that keeps them all landing where they meant to.
 *
 * Tested directly rather than only through the dialog, because a test that mounted the modal would
 * show *a* page opening without saying which request took it there.
 */
describe("normalizeSection", () => {
  it("resolves the retired name to the page that replaced it", () => {
    expect(normalizeSection("connection")).toEqual({ page: "engine", section: "general" });
  });

  /** Node.js was a page of its own under This machine; it is one of this machine's sections now. */
  it("resolves the Node.js alias to this machine's Node.js section", () => {
    expect(normalizeSection("node")).toEqual({ page: "machine", section: "node" });
  });

  it("passes every real page through untouched", () => {
    for (const page of ["engine", "machine", "appearance", "notifications", "keybindings", "account", "about"] as const) {
      expect(normalizeSection(page).page).toBe(page);
    }
  });

  it("still opens the daemon page for a caller that asks for connection", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <SettingsModal open initialSection="connection" onClose={vi.fn()} />
      </AppProvider>,
    );
    expect(shownSection()).toBe("Daemon");
    expect(screen.getByLabelText("daemon url")).toBeDefined();
  });
});
