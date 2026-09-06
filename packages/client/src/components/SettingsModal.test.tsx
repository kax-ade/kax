import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { normalizeSection, SettingsModal, type SettingsSection } from "./SettingsModal.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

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

/** The section the rail is currently highlighting, or `null` while the dialog is closed. */
function shownSection(): string | null {
  if (document.querySelector("[aria-label='close settings']") === null) return null;
  return document.querySelector("[aria-label='settings sections'] [aria-current='page']")?.textContent ?? "(none)";
}


describe("SettingsModal", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  it("defaults to Engine, lists This machine first, and switches pages via the rail", () => {
    renderModal(true);
    expect(screen.getByLabelText("daemon url")).toBeDefined(); // Engine content
    expect(shownSection()).toBe("Engine");
    /*
      The group leads the rail, for the reason Connection led it before: it is where a fresh install
      has something to do. "This machine" itself is **not** in this list -- it is a heading rather
      than a destination, exactly as the machine page's Providers group is, because the parent has
      nothing of its own to show.
    */
    const rail = [...document.querySelectorAll("[aria-label='settings sections'] button")].map((b) => b.textContent);
    expect(rail).toEqual(["Engine", "Node.js", "Appearance", "Keybindings", "Account", "About"]);
    expect(screen.getByText("This machine").tagName).not.toBe("BUTTON");
    // And the two grouped pages are announced as a group, so the nesting is not only visual.
    const group = document.querySelector("[aria-label='settings sections'] [role='group']");
    expect([...(group?.querySelectorAll("button") ?? [])].map((b) => b.textContent)).toEqual(["Engine", "Node.js"]);

    fireEvent.click(screen.getByRole("button", { name: "Appearance" }));
    expect(screen.getByLabelText("theme")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    expect(screen.getByText("CADRE")).toBeDefined();
  });

  /** The person's name is gone (design 2026-09-06 D4): it set an identity nobody reads. */
  it("offers no display-name field anywhere in the dialog", () => {
    renderModal(true);
    expect(screen.queryByLabelText("display name")).toBeNull();
    for (const name of ["Node.js", "Appearance", "Keybindings", "Account", "About"]) {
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
    expect(shownSection()).toBe("Engine");

    // And a reopen starts where the caller asked *even when it asks for the same section as last
    // time*: it is `open` changing that re-arms this, which is why both halves are remembered.
    fireEvent.click(screen.getByRole("button", { name: "About" }));
    rerender(view(false, "connection"));
    expect(shownSection()).toBeNull();
    rerender(view(true, "connection"));
    expect(shownSection()).toBe("Engine");
  });

  it("reaches the Account section, which is where recovery lives", () => {
    // The section's own behaviour is AccountSettings.test.tsx's; what this owns is that the nav entry
    // exists and renders it, because a section unreachable from the rail is a feature nobody can use.
    renderModal(true);
    fireEvent.click(screen.getByRole("button", { name: "Account" }));
    expect(screen.getByText(/No servers joined/)).toBeDefined();
  });

  /**
   * A rail entry must never open onto a header and a close button.
   *
   * `NodeRuntimeSettings` renders nothing without a local daemon to ask, which was invisible while
   * it was one section of a longer page and became an apparently broken destination the moment it
   * became a page of its own. Raised by an independent review.
   *
   * `renderModal` mounts no `LocalDaemonProvider`, so the context is inert — which is exactly the
   * web build, and any window whose daemon has gone.
   */
  it("says why the Node.js page is empty rather than showing an empty page", () => {
    renderModal(true);
    fireEvent.click(screen.getByRole("button", { name: "Node.js" }));
    expect(shownSection()).toBe("Node.js");
    expect(screen.getByText(/no engine on this machine/)).toBeDefined();
    // And it points at the page that fixes it, which is the one next to it in the rail.
    expect(screen.getByText(/Start one under Engine/)).toBeDefined();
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
    expect(normalizeSection("connection")).toBe("engine");
  });

  it("passes every real page through untouched", () => {
    for (const page of ["engine", "node", "appearance", "keybindings", "account", "about"] as const) {
      expect(normalizeSection(page)).toBe(page);
    }
  });

  it("still opens the daemon page for a caller that asks for connection", () => {
    const store = createSessionStore();
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <SettingsModal open initialSection="connection" onClose={vi.fn()} />
      </AppProvider>,
    );
    expect(shownSection()).toBe("Engine");
    expect(screen.getByLabelText("daemon url")).toBeDefined();
  });
});
