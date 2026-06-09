import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { SessionPanel } from "./SessionPanel.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller {
  return { connect: vi.fn(async () => {}), disconnect: vi.fn(async () => {}), spawn: vi.fn(), openSession: vi.fn(), attach: vi.fn(), detach: vi.fn(), sendInput: vi.fn(), decide: vi.fn(), takeover: vi.fn(), grantRole: vi.fn(), acquireTurn: vi.fn(), releaseTurn: vi.fn() };
}

function seed(store: ReturnType<typeof createSessionStore>, cls: "app-managed" | "human-started") {
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: cls },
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
    expect(screen.getByPlaceholderText("Type a message…")).toBeDefined();
  });

  it("shows a Take over button for a running human-started (read-only) session", () => {
    const store = createSessionStore(); seed(store, "human-started");
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    fireEvent.click(screen.getByText(/Take over/));
    expect(controller.takeover).toHaveBeenCalledWith("s-1");
  });

  it("shows the disabled note (not an Allow button) for a permission_request on an ended session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" },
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
