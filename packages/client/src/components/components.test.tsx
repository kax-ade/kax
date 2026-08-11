import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import type { SessionSummary } from "@cadre/protocol";

vi.mock("../editor/MonacoEditor.js", () => ({
  MonacoEditor: ({ value }: { value: string }) => <textarea aria-label="editor" defaultValue={value} />,
}));
vi.mock("./DockArea.js", () => ({ DockArea: () => <div data-testid="dock" /> }));
import { PermissionPrompt } from "./PermissionPrompt.js";
import { SessionSidebar } from "./SessionSidebar.js";
import { SessionPanel } from "./SessionPanel.js";
import { App } from "../App.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { PersistedRelayAccount } from "../store/context.js";
import type { Controller } from "../store/controller.js";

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
    ptyAttach: vi.fn(() => () => {}),
    ptyResync: vi.fn(),
    sendPtyInput: vi.fn(),
    openShell: vi.fn(),
    listShells: vi.fn(),
    shellAttach: vi.fn(() => () => {}),
    shellResync: vi.fn(),
    sendShellInput: vi.fn(),
    resizeShell: vi.fn(),
    claimShell: vi.fn(),
    closeShell: vi.fn(),
    enterPtyMode: vi.fn(),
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
    // `{}` is the mode half of the args and it is empty on purpose: the default interface is `chat`,
    // which sends no `mode` at all so the daemon stays on its by-vendor adapter resolution.
    expect(controller.spawn).toHaveBeenCalledWith("m-1", "codex", ".", {});

    fireEvent.change(screen.getByLabelText("spawn machine"), { target: { value: "m-2" } });
    expect(screen.getByText("+ claude")).toBeDefined();
  });

  /**
   * The sidebar's half of the spawn-time interface choice (§7.1).
   *
   * Different in shape from the dialog's because the vendor **is** the button here rather than a select
   * above it: one interface choice for the whole control, reconciled against each vendor at the click.
   * So the two things worth pinning are that the choice reaches `spawn`'s `args`, and that a vendor the
   * choice cannot apply to is visibly blocked rather than quietly spawning a chat session from a control
   * that says "Terminal + chat".
   */
  it("carries the interface choice into the spawn args, and blocks a vendor that has no terminal", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y" });
    store.getState().setMachines([
      {
        machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z",
        capabilities: ["claude", "codex"],
      },
    ]);
    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionSidebar />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    // The claude button says what it will do, down to the size it is about to fix (§7.3).
    fireEvent.click(screen.getByRole("button", { name: /\+ claude in a terminal at 80 × 24/ }));
    expect(controller.spawn).toHaveBeenCalledWith("m-1", "claude", ".", { mode: "pty", cols: 80, rows: 24 });

    // ...and codex is disabled with the reason on it, rather than silently spawning without a mode.
    const codex = screen.getByRole("button", { name: "+ codex" }) as HTMLButtonElement;
    expect(codex.disabled).toBe(true);
    expect(codex.title).toMatch(/codex cannot run in a terminal/i);
  });

  /**
   * Switching to a machine that cannot honour the choice must leave the **whole surface** agreeing.
   *
   * Found by review, and the original code was wrong: `spawnInterface` lives in `SessionSpawnControls`, so
   * the `key={effectiveMachineId}` that was supposed to reset it re-mounted a *stateless* child and reset
   * nothing. The radio group rendered `Chat` as checked (its own `supported` check said so) while the
   * vendor buttons were still handed `"terminal"` and disabled themselves over it - a control disagreeing
   * with itself. `effectiveSpawnInterfaceFor` now derives one value for both in render.
   */
  it("agrees with itself after switching to a machine that has no terminal-capable vendor", () => {
    const store = createSessionStore();
    activateRelayAccount(store, { relayUrl: "http://relay.test", userId: "u-1", publicKey: "pk", secretKey: "sk", displayName: "Y" });
    store.getState().setMachines([
      { machineId: "m-1", name: "dev-box", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: ["claude"] },
      { machineId: "m-2", name: "laptop", online: true, lastSeenAt: "2026-06-14T00:00:00.000Z", capabilities: ["codex"] },
    ]);
    const controller = noopController();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionSidebar />
      </AppProvider>,
    );

    fireEvent.click(screen.getByRole("radio", { name: "Terminal + chat" }));
    expect(screen.getByRole("radio", { name: "Terminal + chat" }).getAttribute("aria-checked")).toBe("true");

    fireEvent.change(screen.getByLabelText("spawn machine"), { target: { value: "m-2" } });

    // The group says Chat...
    expect(screen.getByRole("radio", { name: /^Chat$/ }).getAttribute("aria-checked")).toBe("true");
    // ...and so does the button, which must therefore be spawnable rather than disabled over a choice the
    // group no longer shows as made.
    const codex = screen.getByRole("button", { name: "+ codex" }) as HTMLButtonElement;
    expect(codex.disabled).toBe(false);
    fireEvent.click(codex);
    expect(controller.spawn).toHaveBeenCalledWith("m-2", "codex", ".", {});

    // ...and going back restores the terminal choice, since that machine can still honour it.
    fireEvent.change(screen.getByLabelText("spawn machine"), { target: { value: "m-1" } });
    expect(screen.getByRole("radio", { name: "Terminal + chat" }).getAttribute("aria-checked")).toBe("true");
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

    // The full control under the transcript, named exactly. The view bar carries a second take-over
    // beside its explanation of why a mirror offers no terminal, so a loose /take over/i would no
    // longer say which one this asserts.
    const button = screen.getByRole("button", { name: /take over \(resume/i });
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
