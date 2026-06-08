import { describe, it, expect, vi } from "vitest";
import { render, screen } from "@testing-library/react";

vi.mock("./editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value }: { value: string }) => <textarea aria-label="editor" defaultValue={value} />,
}));

import { App } from "./App.js";
import { AppProvider } from "./react/context.js";
import { createSessionStore } from "./store/store.js";
import type { Controller } from "./store/controller.js";

function noopController(): Controller {
  return {
    connect: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    spawn: vi.fn(),
    openSession: vi.fn(),
    sendInput: vi.fn(),
    decide: vi.fn(),
    takeover: vi.fn(),
  };
}

describe("App mount", () => {
  it("renders with an empty store without a render loop", () => {
    const store = createSessionStore();
    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <App />
      </AppProvider>,
    );
    // Reaching here means no infinite-render/throw; assert a known control is present.
    expect(screen.getByText("Connect")).toBeDefined();
  });

  it("shows disabled note (not Allow button) for permission_request on an ended session", () => {
    const store = createSessionStore();

    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "ended",
      summary: {
        sessionId: "s-1",
        machineId: "m",
        vendor: "claude",
        cwd: "/x",
        status: "ended",
        startedAt: "2026-06-08T10:00:00Z",
        lastSeq: 0,
        class: "app-managed",
      },
    });
    store.getState().setActiveSession("s-1");
    store.getState().applyEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });

    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <App />
      </AppProvider>,
    );

    expect(screen.getByText(/decision no longer applicable/)).toBeDefined();
    expect(screen.queryByText("Allow")).toBeNull();
  });

  it("shows the cwd file-tree region for a local (mirrored) session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "m-1",
      change: "created",
      summary: {
        sessionId: "m-1",
        machineId: "local", // mirrored/human-started sessions carry the daemon's id, not "gui"
        vendor: "claude",
        cwd: "/proj",
        status: "running",
        startedAt: "2026-06-09T10:00:00Z",
        lastSeq: 0,
        class: "human-started",
      },
    });
    store.getState().setActiveSession("m-1");
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <App />
      </AppProvider>,
    );
    // The file-tree region renders its cwd header whenever a session is active,
    // regardless of which client created the session.
    expect(screen.getByText("/proj")).toBeDefined();
  });
});
