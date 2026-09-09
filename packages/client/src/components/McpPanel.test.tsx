import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { McpPanel } from "./McpPanel.js";
import { McpStrip } from "./transcript/McpStrip.js";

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
    expect(strip.textContent).toBe("1 MCP server connected · 1 failed · 1 starting");
    expect(strip.dataset.connected).toBe("1");
    expect(strip.dataset.broken).toBe("1");
    fireEvent.click(screen.getByRole("button"));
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
    expect(screen.getByTestId("mcp-strip").textContent).toBe("2 MCP servers connected");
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
    expect(button.title).toContain("Re-checks the whole list");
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

  it("follows the active session", () => {
    const { store } = mount(<McpPanel />, (store) => withSession(store, [roster(0, MIXED)]));
    expect(screen.getAllByTestId("mcp-server")).toHaveLength(3);
    act(() => store.getState().setActiveSession(undefined));
    expect(screen.queryAllByTestId("mcp-server")).toHaveLength(0);
    expect(screen.getByTestId("mcp-panel").textContent).toContain("Open a session");
  });
});
