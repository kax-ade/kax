import { describe, it, expect, vi } from "vitest";
import { act, render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { SessionPanel } from "./SessionPanel.js";
import { AppProvider } from "../react/context.js";
import { createSessionStore } from "../store/store.js";
import type { Controller } from "../store/controller.js";

function noop(): Controller {
  return {
    connect: vi.fn(async () => {}),
    connectRelay: vi.fn(async () => {}),
    connectRelayFanout: vi.fn(async () => {}),
    reconnect: vi.fn(async () => {}),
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

function seed(
  store: ReturnType<typeof createSessionStore>,
  cls: "alive" | "occupied" | "dead",
  extra: Partial<SessionSummary> = {},
) {
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: cls, ...extra },
  });
  store.getState().applyEvent({
    type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
    event: { kind: "assistant_text", data: { text: "hello world" } },
  });
}

describe("SessionPanel", () => {
  it("renders the transcript and a writable input for a live session", () => {
    const store = createSessionStore(); seed(store, "alive");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("hello world")).toBeDefined();
    expect(screen.getByPlaceholderText("Type a message...")).toBeDefined();
  });

  it("shows a Take over button for a session another process is running", () => {
    const store = createSessionStore();
    seed(store, "occupied", { occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    // Named for what it *ends*. This is the take-over that kills a process, and its label says so
    // rather than describing the session it produces.
    fireEvent.click(screen.getByText(/Take over \(stops that process\)/));
    expect(controller.takeover).toHaveBeenCalledWith("s-1");
  });

  /**
   * A `dead` conversation is **not** read-only, and offers no take-over at all: typing into it is
   * what wakes it. This is the behaviour the old model could not express - `human-started` made it
   * read-only forever, and forever meant a ritual before every message.
   */
  it("offers no take-over for a dead session, and leaves the composer live", () => {
    const store = createSessionStore(); seed(store, "dead");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByText(/Take over/)).toBeNull();
    expect(screen.getByPlaceholderText("Type a message...")).toBeDefined();
  });

  it("surfaces a later unresolved permission_request after an earlier one was resolved", () => {
    const store = createSessionStore(); seed(store, "alive");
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

  /**
   * The ownership rule for a mirrored session, exercised where the facts live.
   *
   * A mirrored transcript records no identity for whoever typed, so its human turns arrive with no
   * author at all. What decides the side is the session: untracked, on the machine this GUI
   * runs on was typed by the reader. `items-end` is the alignment `UserMessage` gives a turn it
   * considers the reader's.
   */
  function mirrorTurn(store: ReturnType<typeof createSessionStore>, machineId: string) {
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { sessionId: "s-1", machineId, vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 0, ts: "2026-06-09T10:00:00Z",
      event: { kind: "user_message", data: { text: "ship it" } },
    });
  }

  function sideOf(text: string): string {
    const node = screen.getByText(text).closest<HTMLElement>("[class*='items-']");
    if (!node) throw new Error(`no aligned turn wrapper around ${text}`);
    return node.className;
  }

  it("draws an unattributed turn as the reader's when the mirror is this machine's", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" }]);
    mirrorTurn(store, "studio");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(sideOf("ship it")).toContain("items-end");
  });

  it("leaves it on the left when the mirror is another machine's", () => {
    const store = createSessionStore();
    store.getState().setMachines([{ machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" }]);
    mirrorTurn(store, "laptop");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(sideOf("ship it")).toContain("items-start");
  });

  /**
   * The guard: with several machines advertised the client cannot say which one it is sitting at,
   * so `selectLocalMachineId` is `undefined` and *nothing* is claimed. A fallback that matched a
   * session id would be a guess deciding whose words these are.
   */
  it("claims nothing when the local machine cannot be identified", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "studio", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-09T10:00:00Z" },
      { machineId: "laptop", name: "Laptop", online: true, capabilities: ["codex"], lastSeenAt: "2026-06-09T10:00:00Z" },
    ]);
    mirrorTurn(store, "studio");
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(sideOf("ship it")).toContain("items-start");
  });

  /**
   * A disabled composer used to be `disabled:opacity-50` and nothing else - the explanatory prop
   * existed but was never passed outside the tests, so in production a user met a field that would
   * not take typing and no way to find out why.
   */
  it("says why the composer is disabled on an ended session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    // `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too.
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/no longer running/i);
  });

  it("says why the composer is disabled for an observer", () => {
    const store = createSessionStore();
    seed(store, "alive");
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence",
      sessionId: "s-1",
      viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

    // `Message`, not `getByRole("textbox")`: `SessionHeader`'s rename box is one too.
    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    expect(box.disabled).toBe(true);
    const described = document.getElementById(box.getAttribute("aria-describedby") ?? "");
    expect(described?.textContent).toMatch(/observer/i);
  });

  /**
   * **A prompt nobody can answer any more must stop offering to be answered.**
   *
   * This is the defect the `permission_withdrawn` event exists for. The session is still `running`,
   * so none of the older guards (ended, read-only, observer) applies; the gate's deadline denied the
   * tool call ten minutes ago and the buttons were still live.
   */
  it("replaces the buttons with the reason when a request is withdrawn", () => {
    const store = createSessionStore(); seed(store, "alive");
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:10:01Z",
      event: {
        kind: "permission_withdrawn",
        data: { requestId: "r-1", cause: "expired", reason: "nobody answered within 600s, so Bash was refused" },
      },
    });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
    // ...and it says why, rather than vanishing and leaving the reader to wonder what they missed.
    // Twice, deliberately: the pinned bar (which is where the buttons were) and the transcript line
    // that a reader scrolling back will find at the point it happened.
    expect(screen.getAllByText(/nobody answered within 600s/).length).toBeGreaterThanOrEqual(1);
    // Never phrased as somebody's decision: there is no one to name.
    expect(screen.queryByText(/Denied by/)).toBeNull();
    expect(screen.queryByText(/Approved by/)).toBeNull();
  });

  /**
   * The bar picks the *latest* request that is still a question, so the withdrawn one here is the
   * newer of the two. Withdrawing the older one would prove nothing: the search runs newest-first,
   * so it would skip it either way.
   */
  it("falls back to an older open request when the newest was withdrawn", () => {
    const store = createSessionStore(); seed(store, "alive");
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 1, ts: "2026-06-09T10:00:01Z",
      event: { kind: "permission_request", data: { requestId: "r-1", tool: "Bash" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 2, ts: "2026-06-09T10:00:02Z",
      event: { kind: "permission_request", data: { requestId: "r-2", tool: "Write" } },
    });
    store.getState().applyEvent({
      type: "session.event", sessionId: "s-1", seq: 3, ts: "2026-06-09T10:00:03Z",
      event: { kind: "permission_withdrawn", data: { requestId: "r-2", cause: "expired", reason: "it expired" } },
    });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.getByText("Permission requested: Bash")).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(controller.decide).toHaveBeenCalledWith("s-1", "r-1", "allow");
  });

  it("shows the disabled note (not an Allow button) for a permission_request on an ended session", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const },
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

/**
 * `chat | terminal | diff`, and the one entry in it that is not free.
 *
 * The terminal is gated on the live binding being a PTY, exactly as the diff is gated on a worktree
 * plus a VCS that reports file status (§7.1). *Entering* PTY mode is a different act: it is a T1
 * rebind that restarts the agent, and the design says in as many words that it "cannot be a silent
 * toggle" - so the button that does it has to ask first, and the protocol backs that up by making the
 * daemon refuse a restart the caller did not consent to.
 */
describe("the chat | terminal | diff switch", () => {
  function views(): string[] {
    return [...screen.getByRole("group", { name: "session views" }).querySelectorAll("button")].map(
      (button) => button.textContent ?? "",
    );
  }

  function panel(
    store: ReturnType<typeof createSessionStore>,
    controller: Controller,
    props: { kind?: "chat" | "terminal" | "diff"; onOpenView?: (kind: "chat" | "terminal" | "diff") => void } = {},
  ) {
    return render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" kind={props.kind ?? "chat"} onOpenView={props.onOpenView ?? vi.fn()} />
      </AppProvider>,
    );
  }

  const PROJECT: ProjectInfo = {
    projectId: "p-1",
    machineId: "local",
    name: "cadre",
    path: "/x",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: {
        isolation: "worktree", branches: true, aheadBehind: true, merge: true,
        fileStatus: true, stage: false, needsConnection: false,
      },
    },
    health: "ok",
  };

  it("renders no switch at all for a session with only one view", () => {
    // A switch with one entry is noise: it offers no destination and says nothing the tab title does
    // not. The "Run in a terminal…" action is a different thing and is still offered.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    expect(screen.queryByRole("group", { name: "session views" })).toBeNull();
    expect(screen.getByRole("button", { name: /Run in a terminal/ })).toBeDefined();
  });

  it("offers the terminal only once the binding is a pty", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("orders the switch chat | terminal | diff when a session has both", () => {
    const store = createSessionStore();
    seed(store, "alive", { mode: "pty", projectId: "p-1", worktreeId: "w-1" });
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal", "Diff"]);
  });

  it("marks the view the reader is looking at, and leaves it reachable by keyboard", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop(), { kind: "terminal" });
    const terminal = screen.getByRole("button", { name: "Terminal" });
    expect(terminal.getAttribute("aria-current")).toBe("page");
    // Not `disabled`: a disabled control leaves the tab order, so the entry the reader is on would
    // be the one they could not reach.
    expect(terminal.hasAttribute("disabled")).toBe(false);
  });

  it("keeps the current entry listed after its own condition stops holding", () => {
    // A terminal tab whose binding has gone back to sdk still has to say where the reader is; an
    // entry that vanished would leave the switch disagreeing with the pane above it.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop(), { kind: "terminal" });
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("switches the view by opening that session's tab of that kind", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const onOpenView = vi.fn();
    panel(store, noop(), { onOpenView });
    fireEvent.click(screen.getByRole("button", { name: "Terminal" }));
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });
});

describe("entering PTY mode", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller, onOpenView = vi.fn()) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={onOpenView} />
      </AppProvider>,
    );
    return onOpenView;
  }

  it("does not restart the agent on the first click - it asks", () => {
    // The whole rule (§7.1): a T1 rebind tears the agent process down, so the click that causes it
    // must be preceded by the user being told that. This is the test that fails if the button is ever
    // wired straight to the rebind.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(screen.getByText("Run this agent in a terminal?")).toBeDefined();
    // The three consequences a user cannot discover afterwards. The approval one was
    // `/Approvals move into the terminal/` until a `PreToolUse` hook brought the prompt back into
    // CADRE; what a user still cannot discover is that an unanswered call is *refused*, so that is
    // what the pin moved to rather than being deleted.
    expect(screen.getByText(/The agent process restarts/)).toBeDefined();
    expect(screen.getByText(/wait for an Allow \/ Deny in\s+CADRE/)).toBeDefined();
    expect(screen.getByText(/refused if nobody answers/)).toBeDefined();
    expect(screen.getByText(/only when a whole block finishes/)).toBeDefined();
  });

  it("rebinds and opens the terminal once the restart is accepted", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    fireEvent.click(screen.getByRole("button", { name: /Restart in a terminal at/ }));

    // Two operations, per §7.1: the rebind and the view switch. The size is part of the rebind (§7.3),
    // and the default is the protocol's 80x24 rather than nothing.
    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1", { cols: 80, rows: 24 });
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });

  /**
   * The size, chosen in the dialog that already exists (§7.3).
   *
   * It is a property of the binding being created and is fixed for its life, so the only moment it can
   * be chosen for free is before the binding exists - and a second dialog for one act would be a second
   * consent surface for the same restart. There is no continuous control anywhere here: a resize handle
   * would restart the agent per drag frame, which is why viewers letterbox instead.
   */
  it("offers the terminal's size in the same dialog, and sends the one chosen", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    const sizes = screen.getByRole("radiogroup", { name: "terminal size" });
    // The protocol default is the pre-selected one, so a reader who ignores this gets 80x24.
    expect(screen.getByRole("radio", { name: /80 × 24/ }).getAttribute("aria-checked")).toBe("true");

    fireEvent.click([...sizes.querySelectorAll("button")].find((b) => b.textContent?.includes("120"))!);
    expect(screen.getByRole("radio", { name: /120 × 36/ }).getAttribute("aria-checked")).toBe("true");
    // The button says what it will do, so the choice is confirmable without re-reading the list.
    fireEvent.click(screen.getByRole("button", { name: "Restart in a terminal at 120 × 36" }));

    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1", { cols: 120, rows: 36 });
  });

  it("opens at the default again after a choice was abandoned", () => {
    // A pane retargets to another session by changing props rather than remounting
    // (`workbench/panes.tsx`), so a size held across opens is one the reader picked for a *different*
    // conversation - and there is nothing on the second dialog to reveal that.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    fireEvent.click(screen.getByRole("radio", { name: /160 × 48/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    expect(screen.getByRole("radio", { name: /80 × 24/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("radio", { name: /160 × 48/ }).getAttribute("aria-checked")).toBe("false");
  });

  it("changes nothing when the restart is declined", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(onOpenView).not.toHaveBeenCalled();
  });

  it("does not offer it for a read-only mirror, whose process is not ours to restart", () => {
    const store = createSessionStore(); seed(store, "occupied", { mode: undefined });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it to an observer, who may not change the binding", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it on an ended session, which has nothing to restart", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "sdk" },
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it against a daemon that predates the split", () => {
    // No `mode` on the summary means the daemon has no binding concept at all, so a rebind would be
    // refused as an unknown command rather than doing anything.
    const store = createSessionStore(); seed(store, "alive");
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it when the session is already in a terminal", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });
});

/**
 * Each of those refusals, *said out loud*.
 *
 * The block above is the whole of what this pane used to do about them: hide the button and render
 * nothing in its place. The view bar only appears when it has an action to hold, so a mirror - which
 * is most of a real roster, since every `claude` or `codex` a human starts in a terminal becomes one
 * - showed no switch, no button and no sentence. That was reported as "where is the terminal / chat
 * switch, I cannot find it", and it was unanswerable from the screen: an absent control and a broken
 * one look the same.
 *
 * The gates are not loosened here - the daemon enforces every one of them - so these tests assert the
 * *explanation*, and that the one refusal with an escape offers it.
 */
describe("saying why there is no terminal", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={vi.fn()} />
      </AppProvider>,
    );
  }

  function note(): HTMLElement | null {
    return screen.queryByLabelText("terminal unavailable");
  }

  it("names the process holding a session, and takes it over from there", () => {
    const store = createSessionStore();
    seed(store, "occupied", { mode: undefined, occupant: { kind: "process", pid: 4821, cwd: "/x" } });
    const controller = noop();
    panel(store, controller);

    // The pid, not a category. CADRE knows which process it is about to stop, so it says so.
    expect(note()?.textContent).toMatch(/pid 4821/);
    // The escape lives beside the explanation. The button at the bottom of the transcript says
    // nothing about terminals, so a reader hunting for one has no reason to read it as the way there.
    const button = within(note()!).getByRole("button", { name: /take over/i });
    fireEvent.click(button);
    expect(controller.takeover).toHaveBeenCalledWith("s-1");

    /**
     * The caveat reaches the button, not just the pane.
     *
     * It used to ask the reader to know something CADRE knows - "only if the terminal session is
     * idle or closed" - and now states what take-over will *do* to the named process instead.
     * `aria-describedby` is what makes it arrive for a reader who lands on the button by keyboard
     * rather than reading the row.
     */
    const describedBy = button.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy!)?.textContent).toMatch(/pid 4821/);
  });

  /**
   * The sentence that prompted this whole distinction: a signal CADRE found but cannot attribute
   * must not be described as one it can. It says *found*, and it does not promise to stop anything.
   */
  it("says a process was found but unidentifiable, without promising to stop it", () => {
    const store = createSessionStore();
    seed(store, "occupied", {
      mode: undefined,
      occupant: { kind: "unnamed", detail: "a codex process holds this conversation's writer lock" },
    });
    panel(store, noop());
    expect(note()?.textContent).toMatch(/cannot tell which one/i);
    expect(note()?.textContent).not.toMatch(/stops that process/i);
  });

  it("tells an observer it is their role, and does not offer them a takeover that would be refused", () => {
    // `manager.ts` refuses takeover for observers too ("observer role is read-only"), so offering it
    // here would be exactly the invitation-to-be-refused that hiding the buttons was meant to avoid.
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());

    expect(note()?.textContent).toMatch(/collaborator/i);
    expect(within(note()!).queryByRole("button")).toBeNull();
  });

  it("names the daemon when the daemon is what cannot say how the session runs", () => {
    const store = createSessionStore(); seed(store, "alive");
    panel(store, noop());
    expect(note()?.textContent).toMatch(/daemon/i);
  });

  it("says nothing when the button is there to be pressed", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    expect(screen.getByRole("button", { name: /Run in a terminal/ })).toBeDefined();
    expect(note()).toBeNull();
  });

  it("says nothing when the session is already in a terminal - the switch is the answer", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(note()).toBeNull();
  });

  it("says nothing about an ended session, which the composer already explains", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "occupied" as const, mode: undefined },
    });
    panel(store, noop());
    expect(note()).toBeNull();
  });
});

/**
 * Changing the size of a terminal that is already running (§7.3, §4.1).
 *
 * The same T1 rebind entering PTY mode is - the agent process is torn down and the CLI comes back
 * under a new pseudo-terminal - so it gets its own action and its own consent rather than being a
 * quiet control in the view bar. What it must never be is anything that looks continuous: the size is
 * a property of the binding and every viewer letterboxes against it, so a handle that restarted the
 * agent per drag frame would be worse than no control at all.
 */
describe("changing a running terminal's size", () => {
  function panel(store: ReturnType<typeof createSessionStore>, controller: Controller, onOpenView = vi.fn()) {
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" onOpenView={onOpenView} />
      </AppProvider>,
    );
    return onOpenView;
  }

  it("is offered for a session running in a terminal", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    panel(store, noop());
    expect(screen.getByRole("button", { name: /Terminal size/ })).toBeDefined();
  });

  it("is not offered for a session that is not in a terminal - there is no size to change", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Terminal size/ })).toBeNull();
    // The other action is: entering PTY mode is where a size is chosen for a session that has none.
    expect(screen.getByRole("button", { name: /Run in a terminal/ })).toBeDefined();
  });

  it("names the size the binding is running at, once a snapshot has said so", () => {
    // `SessionSummary` carries `mode` but not `cols`/`rows`, so a snapshot is the only source - which is
    // why the label degrades to "Terminal size…" rather than claiming the 80x24 default.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setPtySize("s-1", { cols: 120, rows: 36 });
    panel(store, noop());
    expect(screen.getByRole("button", { name: "Size: 120 × 36…" })).toBeDefined();
  });

  it("does not restart the agent on the first click - it asks, and says it restarts", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Terminal size/ }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(screen.getByText("Restart the terminal at a different size?")).toBeDefined();
    expect(screen.getByText(/restarts the agent process/)).toBeDefined();
  });

  it("refuses to restart for the size it is already on", () => {
    // A rebind to the current size is a restart that changes nothing, and the daemon would carry it out.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setPtySize("s-1", { cols: 100, rows: 30 });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Size: 100/ }));

    const confirm = screen.getByRole("button", { name: "Restart at 100 × 30" });
    expect(confirm.hasAttribute("disabled")).toBe(true);
    expect(screen.getByText(/already running at/)).toBeDefined();
    fireEvent.click(confirm);
    expect(controller.enterPtyMode).not.toHaveBeenCalled();
  });

  it("rebinds at the chosen size, and does not move the reader anywhere", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setPtySize("s-1", { cols: 80, rows: 24 });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Size: 80/ }));
    fireEvent.click(screen.getByRole("radio", { name: /160 × 48/ }));
    fireEvent.click(screen.getByRole("button", { name: "Restart at 160 × 48" }));

    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1", { cols: 160, rows: 48 });
    // Unlike entering PTY mode, there is no view to switch to: the reader is already here.
    expect(onOpenView).not.toHaveBeenCalled();
  });

  it("says so when it does not know the size, instead of implying the choice is a change", () => {
    // Reachable whenever no terminal is open here and no rebind has been seen: a session that was
    // already in a terminal before this window connected. The picker then cannot mark a current size,
    // so confirming may restart the agent at the size it is already on - which the reader has to be
    // told, or it is a silent no-op restart dressed up as a decision.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: "Terminal size…" }));

    expect(screen.getByText(/has not seen this terminal/)).toBeDefined();
    expect(screen.queryByText(/\(current\)/)).toBeNull();
    // Still usable - it is a warning about what is unknown, not a refusal.
    fireEvent.click(screen.getByRole("button", { name: "Restart at 80 × 24" }));
    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1", { cols: 80, rows: 24 });
  });

  it("says nothing of the kind once the size is known", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setPtySize("s-1", { cols: 100, rows: 30 });
    panel(store, noop());

    fireEvent.click(screen.getByRole("button", { name: /Size: 100/ }));

    expect(screen.queryByText(/has not seen this terminal/)).toBeNull();
  });

  it("lists a size the binding is on even when it is not one of the presets", () => {
    // A binding started elsewhere (the CLI, another client) can be any size the daemon accepted. A
    // picker that silently omitted it would report a size the session is not running at.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setPtySize("s-1", { cols: 143, rows: 37 });
    panel(store, noop());

    fireEvent.click(screen.getByRole("button", { name: /Size: 143 × 37/ }));

    expect(screen.getByRole("radio", { name: /143 × 37/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("changes nothing when the restart is declined", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Terminal size/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
  });

  it("is not offered to an observer, who may not change the binding", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    store.getState().setUserId("u-me");
    store.getState().applyEvent({
      type: "presence", sessionId: "s-1", viewers: [{ userId: "u-me", name: "Me", role: "observer" }],
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Terminal size/ })).toBeNull();
  });

  it("is not offered on a session that has ended, which has nothing to restart", () => {
    const store = createSessionStore();
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "ended",
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "pty" },
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Terminal size/ })).toBeNull();
  });

  it("is not offered on a read-only mirror, whose process is not ours to restart", () => {
    const store = createSessionStore(); seed(store, "occupied", { mode: undefined });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Terminal size/ })).toBeNull();
  });
});

describe("a transcript of a session running in a terminal", () => {
  it("says the terminal is ahead of it (§7.2 R1)", () => {
    // §3.2 calls PTY events turn-granular; measured, the unit is one content block per JSONL line (tail
    // polling at 250ms on top) - and a block is written only when finished, so the wait is however long
    // that block takes. Either way this view trails the TUI, and unsaid that reads as broken.
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const note = screen.getByLabelText("transcript granularity");
    expect(note.textContent).toMatch(/only when a whole block finishes/);
    expect(note.getAttribute("role")).toBe("status");
  });

  it("says nothing of the kind for an sdk session, which is live already", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByLabelText("transcript granularity")).toBeNull();
  });

  /**
   * The live half of §7.2 R1: is the terminal working *right now*?
   *
   * Driven by `pty.activity`, an edge-triggered daemon signal held as state in the store - not by a
   * second subscription to the byte stream, which would carry a TUI's every redraw to a view that
   * would discard all of it.
   *
   * **Three states, and the third is the one worth testing hardest.** A session that has never
   * reported gets no light at all: a daemon that does not send the signal, a terminal that has produced
   * no edge yet and a connection that has just come back are indistinguishable from here, and calling
   * any of them "working" would be the client asserting something it was never told.
   */
  describe("the live turn-in-progress indicator", () => {
    function chat(store: ReturnType<typeof createSessionStore>) {
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
      return screen.queryByLabelText("terminal activity");
    }

    it("says the terminal is working while bytes are flowing", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", false);
      const light = chat(store);
      expect(light?.getAttribute("data-pty-activity")).toBe("busy");
      expect(light?.textContent).toMatch(/Working now/);
      // Inside the status region, so a reader is told rather than having to look.
      expect(screen.getByLabelText("transcript granularity").contains(light)).toBe(true);
    });

    it("says it is idle once the terminal has gone quiet", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", true);
      const light = chat(store);
      expect(light?.getAttribute("data-pty-activity")).toBe("idle");
      expect(light?.textContent).toMatch(/Idle/);
    });

    it("shows no light at all for a terminal that has never reported", () => {
      // Tolerating the signal's absence is a requirement, not a fallback: a session that never reports
      // must not be busy forever, and must not be claimed to be idle either.
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      expect(chat(store)).toBeNull();
      // ...while the standing fact about transcript granularity is still there, the other half.
      expect(screen.getByLabelText("transcript granularity").textContent).toMatch(/only when a whole block finishes/);
    });

    it("does not carry a busy light into a session that has ended", () => {
      // The last thing a working terminal does before its session ends is be busy, and no `idle: true`
      // follows a process that exited - so an ungated indicator would stay lit for as long as the tab
      // is open. This is that gate.
      const store = createSessionStore();
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "created",
        summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "pty" },
      });
      store.getState().setPtyIdle("s-1", false);
      store.getState().applyEvent({
        type: "session.lifecycle", sessionId: "s-1", change: "ended",
        summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, state: "alive" as const, mode: "pty" },
      });
      expect(chat(store)).toBeNull();
    });

    it("shows nothing for a session that is not in a terminal", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "sdk" });
      store.getState().setPtyIdle("s-1", false);
      expect(chat(store)).toBeNull();
    });

    it("follows the edges without the panel being remounted", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-1", false);
      chat(store);

      act(() => store.getState().setPtyIdle("s-1", true));
      expect(screen.getByLabelText("terminal activity").getAttribute("data-pty-activity")).toBe("idle");

      act(() => store.getState().setPtyIdle("s-1", false));
      expect(screen.getByLabelText("terminal activity").getAttribute("data-pty-activity")).toBe("busy");
    });

    it("reads its own session's terminal, not another's", () => {
      const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
      store.getState().setPtyIdle("s-2", false);
      expect(chat(store)).toBeNull();
    });
  });

  /**
   * §7.2 R2, as a characterization test.
   *
   * The daemon suppresses `user_message` in PTY mode - the PTY echoes the keystroke and the CLI later
   * writes the turn to the transcript, and `clientMsgId` cannot reconcile the two because the
   * transcript does not carry it. That only holds while the client does not render an echo of its
   * own, which it does not: the transcript is fed from the store by `useExternalStoreRuntime`. This
   * is what would fail if somebody added a local append.
   */
  it("shows nothing until the tail writes the turn", async () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-1" /></AppProvider>);

    const box = screen.getByLabelText<HTMLTextAreaElement>("Message");
    fireEvent.change(box, { target: { value: "run the tests" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));

    // `waitFor`: the composer awaits its (empty) attachment tasks before calling through.
    await waitFor(() => expect(controller.sendInput).toHaveBeenCalledWith("s-1", "run the tests"));
    expect(screen.queryByText("run the tests")).toBeNull();
  });
});

describe("a terminal tab", () => {
  it("renders the terminal and no composer", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    render(
      <AppProvider value={{ store, controller: noop() }}>
        <SessionPanel sessionId="s-1" kind="terminal" onOpenView={vi.fn()} />
      </AppProvider>,
    );
    expect(screen.getByLabelText("terminal")).toBeDefined();
    // In PTY mode the terminal *is* the input channel; a second text box would be a second writer to
    // one process, with no echo of its own to show what it did.
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(screen.queryByText("hello world")).toBeNull();
  });

  it("attaches to the byte stream rather than only to the transcript", () => {
    const store = createSessionStore(); seed(store, "alive", { mode: "pty" });
    const controller = noop();
    render(
      <AppProvider value={{ store, controller }}>
        <SessionPanel sessionId="s-1" kind="terminal" onOpenView={vi.fn()} />
      </AppProvider>,
    );
    expect(controller.ptyAttach).toHaveBeenCalled();
    // Both: the tab still needs the session's own events (status, `binding_changed`) to know what it
    // is looking at, and the two subscriptions are independent on the wire.
    expect(controller.attach).toHaveBeenCalledWith("s-1");
  });
});

describe("a session the daemon no longer lists", () => {
  // Mirrored sessions leave the listing once they fall outside the freshness window or off the LRU,
  // while a panel for one stays open. Attaching anyway returned `unknown session <id>`, which landed
  // in the transcript as a red line that never cleared and explained nothing.
  it("does not attach, and says the session is gone", () => {
    const store = createSessionStore();
    store.getState().setConnection("connected");
    const controller = noop();

    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-missing" /></AppProvider>);

    expect(controller.attach).not.toHaveBeenCalled();
    expect(screen.getByLabelText("session unavailable")).toBeDefined();
    expect(screen.getByText(/no longer available/)).toBeDefined();
  });

  // Before the list arrives there is nothing to conclude, so it must not claim the session is gone.
  it("waits rather than declaring a session missing while still connecting", () => {
    const store = createSessionStore();
    store.getState().setConnection("connecting");
    const controller = noop();

    render(<AppProvider value={{ store, controller }}><SessionPanel sessionId="s-pending" /></AppProvider>);

    expect(controller.attach).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("session unavailable")).toBeNull();
  });

  /**
   * The focus defect, asserted where the DOM order that caused it is visible.
   *
   * `panes.tsx` focused `querySelector("textarea, input, [tabindex]")`, and a selector list matches
   * in **document order** - so it returned the header's rename box, never the composer. Typing into
   * an activated tab therefore renamed the session and committed the message as its name on blur.
   */
  describe("what a session pane focuses", () => {
    function panel() {
      const store = createSessionStore(); seed(store, "alive");
      const { container } = render(
        <AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>,
      );
      return container;
    }

    it("marks the composer, and only the composer, as the pane's focus target", () => {
      const container = panel();
      const targets = container.querySelectorAll("[data-cadre-composer]");
      expect(targets).toHaveLength(1);
      expect(targets[0]).toBe(screen.getByPlaceholderText("Type a message..."));
    });

    it("still has the rename box first in document order - which is why the marker exists", () => {
      // Characterization, not a preference: if this ever stops being true the old selector would
      // have started working by accident, and this test says why the marker is still needed.
      const container = panel();
      expect(container.querySelector("textarea, input, [tabindex]")).toBe(screen.getByLabelText("session name"));
    });
  });

  describe("a command that never left the client", () => {
    it("shows what was not sent, with the text the composer threw away", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent", draft: "deploy the thing" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      const alert = screen.getByRole("alert", { name: "not sent" });
      expect(alert.textContent).toContain("Your message was not sent");
      expect(alert.textContent).toContain("deploy the thing");
    });

    it("belongs to its own session and nobody else's", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-other", { sessionId: "s-other", what: "Your message was not sent" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
    });

    it("can be dismissed", () => {
      const store = createSessionStore(); seed(store, "alive");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent" });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      fireEvent.click(screen.getByText("Dismiss"));

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });
  });
});
