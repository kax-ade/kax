import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { McpPanel } from "./McpPanel.js";
import { McpStrip } from "./transcript/McpStrip.js";
import { tooltipLabel } from "../test-support/tooltipLabel.js";

/**
 * The strip and the column, over a store, because both read the roster off the transcript and the
 * column reads *which* transcript off `activeSessionId`. Three sentences the column distinguishes
 * and the strip's one line are each asserted against a fixture that would make the others wrong.
 */

const SESSION = "s-1";

function roster(seq: number, servers: unknown) {
  return {
    type: "session.event" as const,
    sessionId: SESSION,
    seq,
    ts: `2026-09-03T10:00:0${seq}.000Z`,
    event: { kind: "mcp_status" as const, data: { servers } },
  };
}

function mount(
  node: React.ReactNode,
  seed?: (store: ReturnType<typeof createSessionStore>) => void,
  controller: Partial<Controller> = {},
) {
  const store = createSessionStore();
  seed?.(store);
  return {
    store,
    view: render(
      <AppProvider value={{ store, controller: controller as Controller }}>{node}</AppProvider>,
    ),
  };
}

/**
 * Whether a control is disabled, read off the DOM property.
 *
 * `toBeDisabled` is a jest-dom matcher and this suite does not load them, so asking for it fails
 * as `Invalid Chai property` — which reads like the control is fine.
 */
function disabled(name: string): boolean {
  return (screen.getByRole("button", { name }) as HTMLButtonElement).disabled;
}

/** The two commands the column can send, as spies, plus the controller to hand `mount`. */
function spies() {
  const refreshMcp = vi.fn();
  const restartAgent = vi.fn();
  return { refreshMcp, restartAgent, controller: { refreshMcp, restartAgent } };
}

function withSession(
  store: ReturnType<typeof createSessionStore>,
  events: ReturnType<typeof roster>[],
  vendor: "claude" | "codex" = "claude",
) {
  store.getState().applyEvent({
    type: "session.lifecycle",
    sessionId: SESSION,
    change: "created",
    summary: {
      sessionId: SESSION,
      vendor,
      status: "running",
      // The control is only offered on a live session, and `state` is the field that says so —
      // not `status`, which is the legacy axis (see `cadre-session-status-vs-state`).
      state: "alive",
      cwd: "/w",
      startedAt: "2026-09-03T10:00:00.000Z",
      machineId: "m-1",
      lastSeq: events.length,
    } as never,
  });
  store.getState().setActiveSession(SESSION);
  for (const event of events) store.getState().applyEvent(event);
}

const MIXED = [
  { name: "weather", status: "connected", origin: "session", tools: 3 },
  { name: "perforce", status: "failed", origin: "vendor", error: "program not found" },
  { name: "docs", status: "pending", origin: "vendor" },
];

describe("McpStrip", () => {
  it("draws nothing for a session that has said nothing, or said it has none", () => {
    const { view } = mount(<McpStrip events={[]} onOpen={() => {}} />);
    expect(screen.queryByTestId("mcp-strip")).toBeNull();
    view.rerender(
      <AppProvider value={{ store: createSessionStore(), controller: {} as Controller }}>
        <McpStrip events={[roster(0, [])]} onOpen={() => {}} />
      </AppProvider>,
    );
    expect(screen.queryByTestId("mcp-strip")).toBeNull();
  });

  it("says how many are connected and how many are not, and opens the column on click", () => {
    const onOpen = vi.fn();
    mount(<McpStrip events={[roster(0, MIXED)]} onOpen={onOpen} />);
    const strip = screen.getByTestId("mcp-strip");
    expect(strip.getAttribute("aria-label")).toBe("Show the MCP servers");
    expect(strip.getAttribute("title")).toBe("Show the MCP servers: 1 MCP server connected · 1 failed · 1 starting");
    // The status is no longer visible text, so the description is the only place a screen reader hears it.
    const described = document.getElementById(strip.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toBe("1 MCP server connected · 1 failed · 1 starting");
    expect(strip.dataset.connected).toBe("1");
    expect(strip.dataset.broken).toBe("1");
    // A failure stays visible without a hover: the failed count is drawn on the plug.
    expect(screen.getByTestId("mcp-strip-broken").textContent).toBe("1");
    fireEvent.click(strip);
    expect(onOpen).toHaveBeenCalledTimes(1);
  });

  it("pluralises, and reads the newest roster", () => {
    mount(
      <McpStrip
        events={[
          roster(0, MIXED),
          roster(1, [
            { name: "a", status: "connected" },
            { name: "b", status: "connected" },
          ]),
        ]}
        onOpen={() => {}}
      />,
    );
    expect(screen.getByTestId("mcp-strip").getAttribute("title")).toBe("Show the MCP servers: 2 MCP servers connected");
    // Nothing failed in the newest roster, so the plug carries no count.
    expect(screen.queryByTestId("mcp-strip-broken")).toBeNull();
  });
});

describe("McpPanel", () => {
  it("asks for a session when none is in front", () => {
    mount(<McpPanel />);
    expect(screen.getByTestId("mcp-panel").textContent).toContain("Open a session to see its MCP servers.");
  });

  it("says the session has not reported, which is not the same as having none", () => {
    mount(<McpPanel />, (store) => withSession(store, []));
    const panel = screen.getByTestId("mcp-panel");
    expect(panel.textContent).toContain("has not reported its MCP servers");
    expect(panel.textContent).not.toContain("has no MCP servers");
  });

  it("says the session has none when the vendor said so", () => {
    mount(<McpPanel />, (store) => withSession(store, [roster(0, [])]));
    expect(screen.getByTestId("mcp-panel").textContent).toContain("This session has no MCP servers.");
  });

  it("lists every server, problems first, with origin, tool count and the vendor's error", () => {
    mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)]));
    const rows = screen.getAllByTestId("mcp-server");
    expect(rows.map((row) => row.dataset.status)).toEqual(["failed", "pending", "connected"]);
    expect(rows[0]?.textContent).toContain("perforce");
    expect(rows[0]?.textContent).toContain("failed");
    expect(rows[0]?.textContent).toContain("machine config");
    expect(rows[0]?.textContent).toContain("program not found");
    expect(rows[2]?.textContent).toContain("weather");
    expect(rows[2]?.textContent).toContain("this session");
    expect(rows[2]?.textContent).toContain("3 tools");
    expect(screen.getByTestId("mcp-panel-summary").textContent).toBe(
      "1 MCP server connected · 1 failed · 1 starting",
    );
  });

  /*
    The codex affordance. `mcpServerStatus/list` exists, so the control re-queries — and says so:
    its label names the row, its tooltip says the whole list is re-checked, because the vendor call
    is roster-wide and a per-row promise would be one the protocol cannot keep.
  */
  it("re-queries on a vendor that can be asked again", () => {
    const { refreshMcp, restartAgent, controller } = spies();
    mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)], "codex"), controller);

    const button = screen.getByRole("button", { name: "Refresh perforce" });
    expect(tooltipLabel(button)).toContain("Re-checks the whole list");
    fireEvent.click(button);

    expect(refreshMcp).toHaveBeenCalledWith(SESSION);
    expect(restartAgent).not.toHaveBeenCalled();
    // The row says it is waiting, and says it where the status was — nothing claims the server
    // came back, because nothing knows that yet.
    expect(screen.getAllByTestId("mcp-server")[0]?.textContent).toContain("checking…");
  });

  /*
    And the claude affordance, which is the case the whole design turns on: there is no way to ask
    claude twice, so offering a refresh that silently did nothing would be the button `mcpPane.tsx`
    refused to ship. The restart is offered instead, and only after a confirmation — §4.2.
  */
  it("offers a restart on a vendor that cannot, and sends it only after the confirmation", () => {
    const { refreshMcp, restartAgent, controller } = spies();
    mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)], "claude"), controller);

    expect(screen.queryByRole("button", { name: "Refresh perforce" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Reconnect perforce" }));

    // Nothing has been sent yet: the dialog is the consent, not a notification.
    expect(restartAgent).not.toHaveBeenCalled();
    expect(refreshMcp).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog.textContent).toContain("Restart the agent?");
    expect(dialog.textContent).toContain("The conversation is kept");

    fireEvent.click(screen.getByRole("button", { name: "Restart" }));

    expect(restartAgent).toHaveBeenCalledWith(SESSION);
    expect(refreshMcp).not.toHaveBeenCalled();
  });

  it("sends nothing when the restart is declined", () => {
    const { restartAgent, controller } = spies();
    mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)], "claude"), controller);
    fireEvent.click(screen.getByRole("button", { name: "Reconnect weather" }));

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(restartAgent).not.toHaveBeenCalled();
    // Asserted after the dialog has gone, because an open Radix dialog aria-hides the page behind
    // it and every role query below would find nothing regardless of the bug.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getAllByTestId("mcp-server")).toHaveLength(3);
  });

  /*
    The waiting state is cleared by the roster, never by a timer.

    That is the only honest signal available: `send` reports whether a frame left the client, so a
    spinner that stopped on its own would stop while the vendor was still thinking, and one that
    stopped on the click would never have meant anything.
  */
  /*
    And it is not cleared by anything else the session says.

    The rows are re-folded whenever the transcript array changes identity, so a version of this
    keyed on them cleared "checking…" on the next token of output — which on a working session is
    a few milliseconds after the click, whatever the vendor had answered. Found in review; this is
    the case that fails without the seq.
  */
  it("keeps waiting while the session talks about something else", () => {
    const { controller } = spies();
    const { store } = mount(
      <McpPanel />,
      (store) => withSession(store, [roster(0, MIXED)], "codex"),
      controller,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh weather" }));

    act(() => {
      store.getState().applyEvent({
        type: "session.event",
        sessionId: SESSION,
        seq: 1,
        ts: "2026-09-03T10:00:01.000Z",
        event: { kind: "agent_message", data: { text: "still working" } },
      } as never);
    });

    expect(screen.getByTestId("mcp-panel").textContent).toContain("checking…");
  });

  it("stops waiting when a fresh roster arrives", () => {
    const { controller } = spies();
    const { store } = mount(
      <McpPanel />,
      (store) => withSession(store, [roster(0, MIXED)], "codex"),
      controller,
    );
    fireEvent.click(screen.getByRole("button", { name: "Refresh weather" }));
    expect(screen.getByTestId("mcp-panel").textContent).toContain("checking…");

    act(() => {
      store.getState().applyEvent(roster(1, MIXED));
    });

    expect(screen.getByTestId("mcp-panel").textContent).not.toContain("checking…");
  });

  /*
    Four cases from the independent review pass, each a way the control could promise something it
    cannot deliver — the exact failure `mcpPane.tsx` refused to ship a button for.
  */

  it("gives up waiting on a refusal, which arrives as an error and never as a roster", () => {
    vi.useFakeTimers();
    try {
      const { controller } = spies();
      mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)], "codex"), controller);
      fireEvent.click(screen.getByRole("button", { name: "Refresh weather" }));
      expect(screen.getByTestId("mcp-panel").textContent).toContain("checking…");

      // No roster follows: the daemon refused, or the vendor never answered. Without a bound the
      // row would say "checking…" for the rest of the session, with its control disabled.
      act(() => {
        vi.advanceTimersByTime(21_000);
      });

      expect(screen.getByTestId("mcp-panel").textContent).not.toContain("checking…");
      expect(disabled("Refresh weather")).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not offer to restart twice while the first restart is still in flight", () => {
    const { restartAgent, controller } = spies();
    mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)], "claude"), controller);
    fireEvent.click(screen.getByRole("button", { name: "Reconnect weather" }));
    fireEvent.click(screen.getByRole("button", { name: "Restart" }));

    expect(restartAgent).toHaveBeenCalledTimes(1);
    // A second T1 is a second process kill, not a second question, so the control has to close.
    expect(disabled("Reconnect weather")).toBe(true);
  });

  it("offers nothing on a session that is not alive, whose roster is only a memory", () => {
    mount(<McpPanel />, (store) => {
      withSession(store, [roster(0, MIXED)], "codex");
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: SESSION,
        change: "ended",
        summary: {
          sessionId: SESSION, vendor: "codex", status: "ended", state: "dead", cwd: "/w",
          startedAt: "2026-09-03T10:00:00.000Z", machineId: "m-1", lastSeq: 1,
        } as never,
      });
    });

    // The rows stay — the transcript still holds what the vendor last said, and that is worth
    // reading. What goes is the promise that anything can be done about it.
    expect(screen.getAllByTestId("mcp-server")).toHaveLength(3);
    expect(disabled("Refresh weather")).toBe(true);
  });

  /*
    Two sessions, one server name — the normal case, because a machine's MCP config is shared. Cards
    keyed by name alone reconcile as the same card across the switch, carrying the first session's
    in-flight state and its open confirmation onto the second, where confirming would restart a
    session nobody asked about.
  */
  it("does not carry a row's in-flight state from one session to another", () => {
    const { restartAgent, controller } = spies();
    const { store } = mount(
      <McpPanel />,
      (store) => withSession(store, [roster(0, MIXED)], "claude"),
      controller,
    );
    fireEvent.click(screen.getByRole("button", { name: "Reconnect weather" }));
    expect(screen.getByRole("dialog")).toBeDefined();

    act(() => {
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: "s-2",
        change: "created",
        summary: {
          sessionId: "s-2", vendor: "claude", status: "running", state: "alive", cwd: "/w2",
          startedAt: "2026-09-03T10:00:00.000Z", machineId: "m-1", lastSeq: 1,
        } as never,
      });
      store.getState().setActiveSession("s-2");
      store.getState().applyEvent({
        ...roster(0, [{ name: "weather", status: "connected", origin: "session", tools: 3 }]),
        sessionId: "s-2",
      });
    });

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(restartAgent).not.toHaveBeenCalled();
  });

  it("follows the active session", () => {
    const { store } = mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)]));
    expect(screen.getAllByTestId("mcp-server")).toHaveLength(3);
    act(() => store.getState().setActiveSession(undefined));
    expect(screen.queryAllByTestId("mcp-server")).toHaveLength(0);
    expect(screen.getByTestId("mcp-panel").textContent).toContain("Open a session");
  });
});
