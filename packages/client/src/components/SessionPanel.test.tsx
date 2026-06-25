import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SessionPanel } from "./SessionPanel.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    disconnectContext: vi.fn(async () => {}),
    spawn: vi.fn(),
    spawnTo: vi.fn(),
    openSession: vi.fn(),
    renameSession: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
    sendInput: vi.fn(),
    decide: vi.fn(),
    takeover: vi.fn(),
    grantRole: vi.fn(),
    acquireTurn: vi.fn(),
    releaseTurn: vi.fn(),
    addProject: vi.fn(),
    removeProject: vi.fn(),
    reconnectProject: vi.fn(),
    listProjects: vi.fn(),
    listWorktrees: vi.fn(),
    createWorktree: vi.fn(),
    removeWorktree: vi.fn(),
    mergeWorktree: vi.fn(),
    openReview: vi.fn(),
    browseRoots: vi.fn(async () => ({ home: "", roots: [], separator: "/" })),
    browseDir: vi.fn(async () => ({ machineId: "", path: "", parent: null, entries: [] })),
    addDaemonProject: vi.fn(async () => ({ projectId: "", path: "" })),
    createWorkspace: vi.fn(async () => ({ workspaceId: "", name: "", role: "owner" as const, createdAt: "", projects: [] })),
    joinWorkspace: vi.fn(async () => {}),
    createOrgProject: vi.fn(async () => ({ projectId: "", workspaceId: "", name: "", createdAt: "", checkouts: [] })),
    createCheckout: vi.fn(async () => ({ checkoutId: "", projectId: "", machineId: "", path: "", daemonProjectId: null, createdAt: "" })),
    deleteCheckout: vi.fn(async () => {}),
  };
}

function seed(store: ReturnType<typeof createSessionStore>, cls: "app-managed" | "human-started") {
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: cls },
  });
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
    event: { kind: "assistant_text", data: { text: "hello world" } },
  });
}

describe("SessionPanel", () => {
  it("renders the transcript and a writable input for an app-managed session", () => {
    const store = createSessionStore(); seed(store, "app-managed");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByPlaceholderText("Type a message...")).toBeDefined();
  });

  it("shows a Take over button for a running human-started (read-only) session", () => {
    const store = createSessionStore(); seed(store, "human-started");
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    fireEvent.click(screen.getByText(/Take over/));
    expect(controller.takeover).toHaveBeenCalledWith("s-1");
  });

  it("surfaces a later unresolved permission_request after an earlier one was resolved", () => {
    const store = createSessionStore(); seed(store, "app-managed");
    // First prompt, then resolved.
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: { kind: "approval_resolved", data: { requestId: "r-1", decision: "allow", userId: "u-1", name: "Alice" } },
    });
    // Second prompt, still pending.
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:03Z",
      event: { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    // The second prompt's tool is shown, with live decision buttons.
    expect(screen.getByText("Permission requested: Write")).toBeDefined();
    fireEvent.click(screen.getByText("Allow"));
    expect(controller.decide).toHaveBeenCalledWith("s-1", "r-2", "allow");
  });

  it("shows the disabled note (not an Allow button) for a permission_request on an ended session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText(/decision no longer applicable/)).toBeDefined();
    expect(screen.queryByText("Allow")).toBeNull();
  });
});
