import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import { PTY_GATED } from "../test-support/pty-gate.js";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { MachineRow } from "../store/context.js";
import { SessionModeBadge } from "./SessionModeBadge.js";

/** Nothing here presses a control that reaches the daemon; the badge only reads the store. */
function noop(): Controller {
  return { attach: vi.fn(), detach: vi.fn() } as unknown as Controller;
}

const BASE: SessionSummary = {
  sessionId: "s-1",
  machineId: "local",
  vendor: "claude",
  cwd: "/x",
  name: "x",
  status: "running",
  startedAt: "2026-06-09T10:00:00Z",
  lastSeq: 0,
  state: "alive",
  mode: "sdk",
};

function mount(session: Partial<SessionSummary> = {}, machines?: MachineRow[]): HTMLElement {
  const store = createSessionStore();
  if (machines !== undefined) store.getState().setMachines(machines);
  render(
    <AppProvider value={{ store, controller: noop() }}>
      <SessionModeBadge session={{ ...BASE, ...session }} />
    </AppProvider>,
  );
  return screen.getByRole("button", { name: /interface mode/i });
}

/** The badge, opened - which is the one interaction everything it holds must be reachable through. */
function open(): HTMLElement {
  fireEvent.click(screen.getByRole("button", { name: /interface mode/i }));
  return screen.getByRole("group", { name: /interface/i });
}

/**
 * **The complaint this component answers.**
 *
 * The Preview gate's four-clause paragraph used to be a standing banner across the top of every
 * chat session - the first thing a reader saw inside a conversation, every time, saying something
 * that never changes. It is still every word it was; it is now behind a badge that names the mode
 * instead.
 *
 * The rule the tests below are protecting is that *moving* it did not become *losing* it: one
 * click, from a control that is a real button rather than a hover target, reaches all of it.
 */
describe("SessionModeBadge", () => {
  it("names the mode in a small badge and folds the explanation away behind it", () => {
    const badge = mount();

    expect(badge.textContent).toBe("Chat");
    expect(badge.getAttribute("aria-expanded")).toBe("false");
    // The paragraph the user asked to stop seeing: not on screen until the badge is opened.
    expect(document.body.textContent).not.toMatch(/gated off for the CADRE Preview/i);
    // ...and not smuggled onto a tooltip either, which would be a paragraph reachable by pointer
    // and by nothing else.
    expect(badge.getAttribute("title")).toBeNull();
  });

  it("opens into the mode's name, what that mode means, and why it is this one", () => {
    mount();
    const panel = open();

    expect(screen.getByRole("button", { name: /interface mode/i }).getAttribute("aria-expanded")).toBe("true");
    // The name, again, inside - the badge is uppercase 9px chrome, and the panel is the sentence.
    expect(panel.textContent).toMatch(/Chat/);
    // The description: what a chat binding is, from the copy the spawn dialog already uses.
    expect(panel.textContent).toMatch(/no terminal/i);
    // ...and the whole of the gate paragraph, all four clauses.
    expect(panel.textContent).toMatch(/gated off for the CADRE Preview/i);
    expect(panel.textContent).toMatch(/chat binding/i);
    expect(panel.textContent).toMatch(/retained rather than removed/i);
    expect(panel.textContent).toMatch(/no other machine running this build will differ/i);
  });

  /**
   * A disclosure that only opens on hover is unusable by keyboard and by touch, so this pins the
   * three things that make it neither: a real `button`, in the tab order, wired to the panel it
   * controls.
   */
  it("is a focusable button wired to its panel, not a hover target", () => {
    const badge = mount();

    expect(badge.tagName).toBe("BUTTON");
    expect(badge.tabIndex).toBe(0);
    // Hovering is not the way in.
    fireEvent.mouseOver(badge);
    expect(screen.queryByRole("group", { name: /interface/i })).toBeNull();

    const panel = open();
    expect(badge.getAttribute("aria-controls")).toBe(panel.id);
  });

  it("closes again on Escape, and hands focus back to the badge", () => {
    const badge = mount();
    open();

    fireEvent.keyDown(screen.getByRole("group", { name: /interface/i }), { key: "Escape" });

    expect(screen.queryByRole("group", { name: /interface/i })).toBeNull();
    expect(document.activeElement).toBe(badge);
  });

  /**
   * **The distinction that must survive the move.** `SessionPanel` has always told a machine with
   * no usable CLI apart from one whose daemon loaded no `node-pty` apart from the product-wide
   * Preview gate, because each sends the reader somewhere different - and the Preview sentence read
   * to somebody who has simply never installed the CLI is the wrong one of the three.
   */
  it("blames the missing CLI, not the Preview gate, on a machine that cannot launch the vendor", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH.";
    mount({}, [{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: [], adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }]);
    const panel = open();

    expect(panel.textContent).toMatch(/This machine cannot run Claude at all/i);
    // The daemon's own words, verbatim: it names the executable it looked for and the two fixes.
    expect(panel.textContent).toContain(said);
    expect(panel.textContent).not.toMatch(/gated off for the CADRE Preview/i);
    expect(panel.textContent).not.toMatch(/node-pty/);
  });

  it.skipIf(PTY_GATED)("blames node-pty, not the Preview gate, when the daemon advertises no pty adapter", () => {
    mount({}, [{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "sdk" }],
    }]);
    const panel = open();

    expect(panel.textContent).toMatch(/This machine can run Claude, but not in a terminal/i);
    expect(panel.textContent).toMatch(/node-pty/);
    expect(panel.textContent).not.toMatch(/gated off for the CADRE Preview/i);
  });

  /**
   * A session that is *already* in a terminal is not being kept out of one, so it is told nothing
   * about a gate - it is told what running in a terminal costs, which is the half of that copy a
   * reader in one can act on.
   */
  it("names the terminal mode and says what it costs, with no gate note at all", () => {
    const badge = mount({ mode: "pty" }, [{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
    }]);
    expect(badge.textContent).toBe("Terminal + chat");

    const panel = open();
    expect(panel.textContent).toMatch(/switching between them costs nothing/i);
    expect(panel.textContent).toMatch(/only when a whole block finishes/i);
    expect(panel.textContent).not.toMatch(/gated off for the CADRE Preview/i);
  });

  /**
   * ...and neither is a chat session on a machine that *does* offer a terminal. The mode is a
   * choice there rather than a refusal, so there is no "why" to answer.
   */
  it("says nothing about why when a terminal is on offer and chat was simply chosen", () => {
    mount({ mode: "sdk" }, [{
      machineId: "local", name: "This machine", online: true, lastSeenAt: "",
      capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }],
    }]);
    const panel = open();

    expect(panel.textContent).toMatch(/no terminal/i);
    expect(panel.textContent).not.toMatch(/gated off for the CADRE Preview/i);
    expect(within(panel).queryByText(/Why this one/i)).toBeNull();
  });
});
