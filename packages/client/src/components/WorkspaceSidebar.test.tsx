import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { WorkspaceSidebar } from "./WorkspaceSidebar.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";
import type { SessionSummary } from "@cadre/protocol";

function noop(): Controller {
  return { connect: vi.fn(async () => {}), connectRelay: vi.fn(async () => {}), connectRelayFanout: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), spawn: vi.fn(), openSession: vi.fn(), attach: vi.fn(), detach: vi.fn(), sendInput: vi.fn(), decide: vi.fn(), takeover: vi.fn(), grantRole: vi.fn(), acquireTurn: vi.fn(), releaseTurn: vi.fn() };
}
function seed(store: ReturnType<typeof createSessionStore>) {
  const s: SessionSummary = { sessionId: "s-1", machineId: "gui", vendor: "claude", cwd: "/proj", name: "proj", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" };
  store.getState().applyEvent({ type: "session.list.result", sessions: [s] });
}

describe("WorkspaceSidebar", () => {
  it("shows Ungrouped sessions, creates a workspace, assigns, and opens on click", () => {
    const store = createSessionStore(); seed(store);
    const onOpenSession = vi.fn();
    render(<AppProvider value={{ store, controller: noop() }}><WorkspaceSidebar onOpenSession={onOpenSession} /></AppProvider>);

    expect(screen.getByText("Ungrouped")).toBeDefined();
    expect(screen.getByText(/~\/proj/)).toBeDefined();

    fireEvent.click(screen.getByLabelText("new workspace"));
    expect(store.getState().workspaces).toHaveLength(1);

    const wsId = store.getState().workspaces[0].id;
    fireEvent.change(screen.getByLabelText("assign s-1"), { target: { value: wsId } });
    expect(store.getState().workspaces[0].sessionIds).toEqual(["s-1"]);

    fireEvent.click(screen.getByText(/~\/proj/));
    expect(onOpenSession).toHaveBeenCalledWith("s-1");
  });

  it("spawns a session via the spawn buttons", () => {
    const store = createSessionStore();
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><WorkspaceSidebar onOpenSession={vi.fn()} /></AppProvider>);
    fireEvent.click(screen.getByText("+ claude"));
    expect(controller.spawn).toHaveBeenCalledWith("gui", "claude", ".");
  });
});
