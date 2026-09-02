import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import { SubagentStrip } from "./SubagentStrip.js";

/** Only `spawnSubagent` is reached from the strip; everything else on the interface is a stub. */
function controller(): Controller & { spawnSubagent: ReturnType<typeof vi.fn> } {
  return { spawnSubagent: vi.fn() } as unknown as Controller & { spawnSubagent: ReturnType<typeof vi.fn> };
}

function summary(sessionId: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId, machineId: "m-1", vendor: "claude", cwd: "/repo", name: sessionId, status: "running",
    startedAt: "2026-09-02T10:00:00Z", lastSeq: -1, state: "alive", ...extra,
  };
}

function seed(sessions: SessionSummary[], machine?: { capabilities: ("claude" | "codex" | "gemini")[]; unavailable?: { vendor: "claude" | "codex" | "gemini"; reason: string }[] }) {
  const store = createSessionStore();
  store.getState().applyEvent({ type: "session.list.result", sessions });
  if (machine) {
    store.getState().setMachines([{
      machineId: "m-1", name: "Studio", online: true, lastSeenAt: "2026-09-02T10:00:00Z",
      capabilities: machine.capabilities, ...(machine.unavailable ? { unavailable: machine.unavailable } : {}),
    }]);
  }
  return store;
}

function mount(store: ReturnType<typeof createSessionStore>, sessionId: string, onOpen = vi.fn()) {
  const c = controller();
  render(
    <AppProvider value={{ store, controller: c }}>
      <SubagentStrip sessionId={sessionId} onOpen={onOpen} />
    </AppProvider>,
  );
  return { controller: c, onOpen };
}

describe("SubagentStrip", () => {
  it("lists the running children and not the finished ones", () => {
    const store = seed([
      summary("s-parent"),
      summary("s-a", { parentSessionId: "s-parent", name: "Refactor the tests", vendor: "codex" }),
      summary("s-b", { parentSessionId: "s-parent", name: "Write the migration", status: "ended", state: "dead" }),
      summary("s-other", { name: "Somebody else's" }),
    ]);
    mount(store, "s-parent");

    const rows = screen.getAllByTestId("subagent-row");
    expect(rows.map((row) => row.getAttribute("data-session-id"))).toEqual(["s-a"]);
    expect(screen.getByText("Refactor the tests")).toBeDefined();
    expect(screen.queryByText("Write the migration")).toBeNull();
    expect(screen.getByText("1 subagent running")).toBeDefined();
  });

  it("opens a child on click, through the injected seam", () => {
    const store = seed([summary("s-parent"), summary("s-a", { parentSessionId: "s-parent" })]);
    const { onOpen } = mount(store, "s-parent");

    fireEvent.click(screen.getByTestId("subagent-row"));

    expect(onOpen).toHaveBeenCalledWith("s-a");
  });

  it("starts a subagent of this chat with the vendor that was pressed", () => {
    const store = seed([summary("s-parent")]);
    const { controller: c } = mount(store, "s-parent");

    fireEvent.click(screen.getByTestId("subagent-start-codex"));

    expect(c.spawnSubagent).toHaveBeenCalledWith("s-parent", "codex");
    expect(screen.getByText("No subagents")).toBeDefined();
  });

  it("disables a vendor the machine says it cannot run, with the daemon's own reason", () => {
    const store = seed([summary("s-parent")], {
      capabilities: ["claude"],
      unavailable: [{ vendor: "codex", reason: "codex is not on PATH" }],
    });
    mount(store, "s-parent");

    const codex = screen.getByTestId("subagent-start-codex");
    expect(codex).toHaveProperty("disabled", true);
    expect(codex.getAttribute("title")).toBe("codex is not on PATH");
    expect(screen.getByTestId("subagent-start-claude")).toHaveProperty("disabled", false);
  });

  it("disables both buttons while a spawn is in flight", () => {
    const store = seed([summary("s-parent")]);
    store.getState().setSubagentSpawning("s-parent", true);
    mount(store, "s-parent");

    expect(screen.getByTestId("subagent-start-claude")).toHaveProperty("disabled", true);
    expect(screen.getByTestId("subagent-start-codex")).toHaveProperty("disabled", true);
  });

  it("is absent for a dead chat with nothing running, and present for one with a running child", () => {
    const dead = seed([summary("s-parent", { status: "ended", state: "dead" })]);
    const { unmount } = render(
      <AppProvider value={{ store: dead, controller: controller() }}><SubagentStrip sessionId="s-parent" /></AppProvider>,
    );
    expect(screen.queryByTestId("subagent-strip")).toBeNull();
    unmount();

    const orphaned = seed([
      summary("s-parent", { status: "ended", state: "dead" }),
      summary("s-a", { parentSessionId: "s-parent" }),
    ]);
    mount(orphaned, "s-parent");
    expect(screen.getByTestId("subagent-row").getAttribute("data-session-id")).toBe("s-a");
    // A dead chat is not a place to start delegating from: the buttons are gone, the list is not.
    expect(screen.queryByTestId("subagent-start-claude")).toBeNull();
  });

  it("renders nothing inside a subagent's own pane", () => {
    const store = seed([summary("s-parent"), summary("s-a", { parentSessionId: "s-parent" })]);
    mount(store, "s-a");

    expect(screen.queryByTestId("subagent-strip")).toBeNull();
  });
});
