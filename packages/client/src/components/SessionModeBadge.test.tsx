import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import { PTY_GATED } from "../test-support/pty-gate.js";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { MachineRow } from "../store/context.js";
import { placePanel, SessionModeBadge, type AnchorBox } from "./SessionModeBadge.js";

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
    expect(document.body.textContent).not.toMatch(/not available in this release/i);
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
    // ...and the whole of the gate paragraph, both sentences.
    expect(panel.textContent).toContain(
      "Terminal (pty) bindings are not available in this release, so this conversation runs as a chat "
      + "binding. This is the same on every machine running this build.",
    );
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
    // The panel scrolls when its explanation is long and nothing inside it takes focus, so focus goes
    // into it on open - rather than to a tab stop at the end of the document, where it is portaled.
    expect(document.activeElement).toBe(panel);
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
    expect(panel.textContent).not.toMatch(/not available in this release/i);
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
    expect(panel.textContent).not.toMatch(/not available in this release/i);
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
    expect(panel.textContent).not.toMatch(/not available in this release/i);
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
    expect(panel.textContent).not.toMatch(/not available in this release/i);
    expect(within(panel).queryByText(/Why this one/i)).toBeNull();
  });
});

/**
 * **The two rules the panel's geometry has to keep at once**, which is where they are stated.
 *
 * The panel is `fixed` and portaled to `document.body`, because in buddy mode the header row lives
 * inside a 40px `overflow: hidden` title strip that was cutting the whole disclosure off. The price
 * of that escape is that `max-w-[calc(100%-1.5rem)]` no longer resolves against anything, so the
 * constraint an independent review put on #444 - *never wider than the pane, never hanging out of
 * it* - has to be arithmetic instead. This is that arithmetic, and it is a pure function precisely
 * so its interesting geometries can be written down: no browser produces a row hanging past the
 * right of the window on request.
 *
 * `session-mode-badge-layer.spec.ts` is the other half and cannot be replaced by this one - it is
 * what proves the panel is the thing the cursor lands on in the shipping window.
 */
describe("placePanel", () => {
  /** The badge itself, which only matters when there is no row: 40px at the right of the row. */
  const badge: AnchorBox = { left: 1131, right: 1162, bottom: 35, width: 31 };
  /** The header row as the app actually measures it in a 1280px window. */
  const row: AnchorBox = { left: 366, right: 1222, bottom: 37, width: 856 };

  it("hangs the panel a gutter in from the row, a gap below it", () => {
    const at = placePanel(badge, row, 1280);

    expect(at.top).toBe(41);
    // Right edge at 1210 = the row's 1222 less the 12px gutter the row keeps (`px-3`).
    expect(1280 - at.right).toBe(1210);
    // ...and a gutter at the other end too, which is what stops 20rem being a promise a narrow pane
    // cannot keep.
    expect(at.maxWidth).toBe(856 - 24);
  });

  it("keeps both gutters in a pane narrower than the panel wants to be", () => {
    const narrow: AnchorBox = { left: 0, right: 272, bottom: 37, width: 272 };
    const at = placePanel(badge, narrow, 1280);

    expect(1280 - at.right).toBe(260);
    expect(at.maxWidth).toBe(248);
    // The left edge lands back on the row's own gutter rather than off the front of the pane, which
    // is the defect this cap exists for.
    expect(260 - at.maxWidth).toBe(12);
  });

  /**
   * **The case where holding the panel on screen used to break holding it inside the row.**
   *
   * The first version of this stated the two rules apart - floor `right` at a gutter, cap the width
   * at the row's - and a review found the geometry where both fire together: the right edge is
   * pulled in to the window while the width is still the row's, so the left edge ends up far left of
   * the row. Intersecting the two intervals first is what makes that unrepresentable, and this is the
   * arithmetic that says so.
   */
  it("stays inside the row even when the row hangs off the right of the window", () => {
    const offscreen: AnchorBox = { left: 900, right: 1200, bottom: 37, width: 300 };
    const at = placePanel(badge, offscreen, 1000);

    const right = 1000 - at.right;
    // Pulled onto the screen...
    expect(right).toBe(988);
    // ...without dragging the left edge off the row: 988 - 76 = 912 = the row's left plus a gutter.
    expect(right - at.maxWidth).toBe(912);
  });

  /**
   * A zero-width anchor is the absence of layout - jsdom, or a first measurement before the pane has
   * a size - and not a pane of no width. Resolving the cap against it would collapse the panel to
   * nothing, which is the disclosure being unreachable again by another route.
   */
  it("falls back to the viewport rather than collapsing when nothing has been laid out", () => {
    const nothing: AnchorBox = { left: 0, right: 0, bottom: 0, width: 0 };

    expect(placePanel(nothing, nothing, 1024).maxWidth).toBe(1000);
    // And the same for a row that is on screen in name only.
    expect(placePanel(badge, { left: -900, right: -600, bottom: 37, width: 300 }, 1000).maxWidth).toBe(976);
  });
});
