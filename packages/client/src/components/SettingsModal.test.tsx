import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { normalizeSection, SettingsModal, type SettingsSection } from "./SettingsModal.js";
import { getMachineSettingsDialog, resetMachineSettingsDialog } from "./machine/machineSettingsDialogStore.js";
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
  beforeEach(() => { localStorage.clear(); resetMachineSettingsDialog(); });
  afterEach(() => localStorage.clear());

  it("defaults to Daemon, keeps only the engine and a door under This machine, and switches pages via the rail", () => {
    renderModal(true);
    expect(shownSection()).toBe("Daemon");
    expect(screen.getByLabelText("daemon url")).toBeDefined();
    /*
      This machine's own sections are the Machine settings dialog's alone now (owner, 2026-10-20):
      the group keeps the engine, which is this app's, and a door to that dialog. "This machine"
      itself is a heading rather than a destination.
    */
    const rail = [...document.querySelectorAll("[aria-label='settings sections'] button")].map((b) => b.textContent);
    expect(rail).toEqual(["Daemon", "Machine settings…", "Appearance", "Notifications", "Keybindings", "Account", "Experiments", "About"]);
    expect(screen.getByText("This machine").tagName).not.toBe("BUTTON");
    const group = document.querySelector("[aria-label='settings sections'] [role='group']");
    expect([...(group?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(["Daemon", "Machine settings…"]);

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
    for (const name of ["Daemon", "Appearance", "Keybindings", "Account", "About"]) {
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
   * With no local machine on the roster (the web build, a daemon that has not connected) there is no
   * machine for the door to open: refused, reachably, rather than a click that does nothing.
   */
  it("refuses the Machine settings door when there is no local machine", () => {
    renderModal(true);
    const door = screen.getByRole("button", { name: "Machine settings…" });
    expect(door.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(door);
    expect(getMachineSettingsDialog()).toBeUndefined();
  });

  /**
   * **This machine's settings are their own dialog** (owner, 2026-10-20). The door opens it for the
   * local machine; `AppShell` closes this one when it does, so only one dialog is ever up.
   */
  it("opens this machine's Machine settings dialog from the door", () => {
    renderWithLocalMachine();
    fireEvent.click(screen.getByRole("button", { name: "Machine settings…" }));
    expect(getMachineSettingsDialog()).toMatchObject({ machineId: "local", machineName: "This machine", section: "general" });
  });

  it("no longer draws this machine's sections itself", () => {
    renderWithLocalMachine({}, "node");
    expect(shownSection()).toBe("Daemon");
    expect(screen.queryByTestId("node-runtime-settings")).toBeNull();
    expect(screen.queryByRole("button", { name: "Claude" })).toBeNull();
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
    expect(normalizeSection("connection")).toEqual({ page: "engine" });
  });

  /** This machine's sections left App settings; the old aliases land on the group's one page. */
  it("resolves the This machine aliases to Engine", () => {
    for (const alias of ["machine", "node", "providers"] as const) {
      expect(normalizeSection(alias).page).toBe("engine");
    }
  });

  it("passes every real page through untouched", () => {
    for (const page of ["engine", "appearance", "notifications", "keybindings", "account", "about"] as const) {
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
