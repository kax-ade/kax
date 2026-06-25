import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { SessionEventMsg, SessionSummary } from "@cadre/protocol";

vi.mock("../editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value }: { value: string }) => <textarea aria-label="editor" defaultValue={value} />,
}));
vi.mock("./DockArea.js", () => ({ DockArea: () => <div data-testid="dock" /> }));
import { TranscriptView } from "./TranscriptView.js";
import { PermissionPrompt } from "./PermissionPrompt.js";
import { MessageInput } from "./MessageInput.js";
import { SessionSidebar } from "./SessionSidebar.js";
import { SessionPanel } from "./SessionPanel.js";
import { App } from "../App.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { PersistedRelayAccount } from "../store/context.js";
import type { Controller } from "../store/controller.js";

function evt(seq: number, kind: SessionEventMsg["event"]["kind"], data: unknown): SessionEventMsg {
  return { type: "session.event", sessionId: "s-1", seq, ts: "2026-06-08T10:00:00Z", event: { kind, data } };
}

describe("TranscriptView", () => {
  it("renders assistant text and tool calls by kind", () => {
    render(
      <TranscriptView
        events={[
          evt(0, "assistant_text", { text: "hello world" }),
          evt(1, "tool_call", { name: "Bash" }),
        ]}
      />,
    );
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByText(/Bash/)).toBeDefined();
  });

  it("renders the raw line for transcript_line fallback events", () => {
    render(<TranscriptView events={[evt(0, "transcript_line", { raw: "some raw line" })]} />);
    expect(screen.getByText("some raw line")).toBeDefined();
  });
});

describe("PermissionPrompt", () => {
  it("fires onDecide with allow/deny", () => {
    const onDecide = vi.fn();
    render(<PermissionPrompt requestId="r-1" tool="Bash" onDecide={onDecide} />);
    fireEvent.click(screen.getByText("Allow"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "allow");
    fireEvent.click(screen.getByText("Deny"));
    expect(onDecide).toHaveBeenCalledWith("r-1", "deny");
  });
});

describe("MessageInput", () => {
  it("submits trimmed text and clears", () => {
    const onSend = vi.fn();
    render(<MessageInput onSend={onSend} disabled={false} />);
    const box = screen.getByPlaceholderText<HTMLInputElement>("Type a message...");
    fireEvent.change(box, { target: { value: "  hi  " } });
    fireEvent.submit(box.closest("form")!);
    expect(onSend).toHaveBeenCalledWith("hi");
    expect(box.value).toBe("");
  });

  it("disables input and shows a read-only note when read-only", () => {
    render(<MessageInput onSend={vi.fn()} disabled={false} readOnly />);
    expect(screen.getByRole<HTMLInputElement>("textbox").disabled).toBe(true);
    expect(screen.getByText(/read-only/i)).toBeDefined();
  });

  it("leaves input enabled for an app-managed (not read-only) session", () => {
    render(<MessageInput onSend={vi.fn()} disabled={false} />);
    expect(screen.getByRole<HTMLInputElement>("textbox").disabled).toBe(false);
    expect(screen.queryByText(/read-only/i)).toBeNull();
  });
});

function summary(sessionId: string, cls: SessionSummary["class"]): SessionSummary {
  return {
    sessionId,
    machineId: "m",
    vendor: "claude",
    cwd: "/x",
    name: "x",
    status: "running",
    startedAt: "2026-06-08T10:00:00Z",
    lastSeq: 0,
    class: cls,
  };
}

function noopController(): Controller {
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
    sendInput: vi.fn(),
    decide: vi.fn(),
    attach: vi.fn(),
    detach: vi.fn(),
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

function activateRelayAccount(store: ReturnType<typeof createSessionStore>, account: PersistedRelayAccount) {
  store.getState().addRelayAccount(account);
  store.getState().ensureContextForAccount(account);
  store.getState().setActiveScope({ contextId: account.relayUrl });
}

describe("SessionSidebar", () => {
  it("shows a read-only badge for human-started sessions and not for app-managed", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [summary("s-human", "human-started"), summary("s-app", "app-managed")],
    });
    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <SessionSidebar />
      </AppProvider>,
    );
    expect(screen.getByLabelText(/read-only/i)).toBeDefined();
    expect(screen.getAllByLabelText(/read-only/i)).toHaveLength(1);
  });

  it("shows machine names and filters relay spawn vendors by selected machine capabilities", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y" });
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: ["codex"] },
      { machineId: "m-2", name: "laptop", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: ["claude"] },
    ]);
    store.getState().applyEvent({ type: "session.list.result", sessions: [{ ...summary("s-1", "app-managed"), machineId: "m-1" }] });
    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionSidebar />
      </AppProvider>,
    );

    expect(screen.getAllByText(/dev-box/).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByText("+ claude")).toBeNull();
    fireEvent.click(screen.getByText("+ codex"));
    expect(controller.spawn).toHaveBeenCalledWith("m-1", "codex", ".");

    fireEvent.change(screen.getByLabelText("spawn machine"), { target: { value: "m-2" } });
    expect(screen.getByText("+ claude")).toBeDefined();
  });
});

describe("SessionPanel permission prompt for read-only sessions", () => {
  it("does not render the interactive prompt for a read-only session with a pending permission_request", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: summary("s-1", "human-started"),
    });
    store.getState().applyEvent({
      type: "session.event",
      sessionId: "s-1",
      seq: 0,
      ts: "2026-06-08T10:00:00Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <SessionPanel sessionId="s-1" />
      </AppProvider>,
    );

    expect(screen.queryByText("Allow")).toBeNull();
    expect(screen.queryByText("Deny")).toBeNull();
    expect(screen.getByText(/permission decisions are made/i)).toBeDefined();
  });
});

describe("SessionPanel take-over button for human-started running sessions", () => {
  it("renders a take-over button and calls controller.takeover with the active session id", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: summary("s-1", "human-started"),
    });
    const controller = noopController();

    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" />
      </AppProvider>,
    );

    const button = screen.getByRole("button", { name: /take over/i });
    expect(button).toBeDefined();
    fireEvent.click(button);
    expect(controller.takeover).toHaveBeenCalledWith("s-1");
  });

  it("does not render a take-over button for an app-managed active session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-app",
      change: "created",
      summary: summary("s-app", "app-managed"),
    });

    render(
      <AppProvider value={{ store, controller: noopController() }}>
        <SessionPanel sessionId="s-app" />
      </AppProvider>,
    );

    expect(screen.queryByRole("button", { name: /take over/i })).toBeNull();
  });
});
