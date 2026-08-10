import { describe, it, expect, vi } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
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
  cls: "app-managed" | "human-started",
  extra: Partial<SessionSummary> = {},
) {
  store.getState().applyEvent({
    type: "session.lifecycle", sessionId: "s-1", change: "created",
    summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: cls, ...extra },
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

  /**
   * The ownership rule for a mirrored session, exercised where the facts live.
   *
   * A mirrored transcript records no identity for whoever typed, so its human turns arrive with no
   * author at all. What decides the side is the session: `human-started` on the machine this GUI
   * runs on was typed by the reader. `items-end` is the alignment `UserMessage` gives a turn it
   * considers the reader's.
   */
  function mirrorTurn(store: ReturnType<typeof createSessionStore>, machineId: string) {
    store.getState().applyEvent({
      type: "session.lifecycle", sessionId: "s-1", change: "created",
      summary: { sessionId: "s-1", machineId, vendor: "claude", cwd: "/x", name: "x", status: "running", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "human-started" },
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
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed" },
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
    seed(store, "app-managed");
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    panel(store, noop());
    expect(screen.queryByRole("group", { name: "session views" })).toBeNull();
    expect(screen.getByRole("button", { name: /Run in a terminal/ })).toBeDefined();
  });

  it("offers the terminal only once the binding is a pty", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("orders the switch chat | terminal | diff when a session has both", () => {
    const store = createSessionStore();
    seed(store, "app-managed", { mode: "pty", projectId: "p-1", worktreeId: "w-1" });
    store.getState().applyEvent({ type: "project.list.result", projects: [PROJECT] });
    panel(store, noop());
    expect(views()).toEqual(["Chat", "Terminal", "Diff"]);
  });

  it("marks the view the reader is looking at, and leaves it reachable by keyboard", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    panel(store, noop(), { kind: "terminal" });
    expect(views()).toEqual(["Chat", "Terminal"]);
  });

  it("switches the view by opening that session's tab of that kind", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    const controller = noop();
    panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(screen.getByText("Run this agent in a terminal?")).toBeDefined();
    // The three consequences a user cannot discover afterwards.
    expect(screen.getByText(/The agent process restarts/)).toBeDefined();
    expect(screen.getByText(/Approvals move into the terminal/)).toBeDefined();
    expect(screen.getByText(/one turn at a time/)).toBeDefined();
  });

  it("rebinds and opens the terminal once the restart is accepted", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    fireEvent.click(screen.getByRole("button", { name: "Restart in a terminal" }));

    // Two operations, per §7.1: the rebind and the view switch.
    expect(controller.enterPtyMode).toHaveBeenCalledWith("s-1");
    expect(onOpenView).toHaveBeenCalledWith("terminal");
  });

  it("changes nothing when the restart is declined", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    const controller = noop();
    const onOpenView = panel(store, controller);

    fireEvent.click(screen.getByRole("button", { name: /Run in a terminal/ }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    expect(controller.enterPtyMode).not.toHaveBeenCalled();
    expect(onOpenView).not.toHaveBeenCalled();
  });

  it("does not offer it for a read-only mirror, whose process is not ours to restart", () => {
    const store = createSessionStore(); seed(store, "human-started", { mode: "mirror" });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it to an observer, who may not change the binding", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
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
      summary: { sessionId: "s-1", machineId: "local", vendor: "claude", cwd: "/x", name: "x", status: "ended", startedAt: "2026-06-09T10:00:00Z", lastSeq: 0, class: "app-managed", mode: "sdk" },
    });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it against a daemon that predates the split", () => {
    // No `mode` on the summary means the daemon has no binding concept at all, so a rebind would be
    // refused as an unknown command rather than doing anything.
    const store = createSessionStore(); seed(store, "app-managed");
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });

  it("does not offer it when the session is already in a terminal", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
    panel(store, noop());
    expect(screen.queryByRole("button", { name: /Run in a terminal/ })).toBeNull();
  });
});

describe("a transcript of a session running in a terminal", () => {
  it("says the terminal is ahead of it (§7.2 R1)", () => {
    // §3.2: PTY events are turn-granular where SDK events are token-granular, and the design says
    // that gap "is inherent and cannot be closed". Unsaid, side-by-side viewing reads as broken.
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    const note = screen.getByLabelText("turn granularity");
    expect(note.textContent).toMatch(/a whole turn at a time/);
    expect(note.getAttribute("role")).toBe("status");
  });

  it("says nothing of the kind for an sdk session, which is live already", () => {
    const store = createSessionStore(); seed(store, "app-managed", { mode: "sdk" });
    render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);
    expect(screen.queryByLabelText("turn granularity")).toBeNull();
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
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
    const store = createSessionStore(); seed(store, "app-managed", { mode: "pty" });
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
      const store = createSessionStore(); seed(store, "app-managed");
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
      const store = createSessionStore(); seed(store, "app-managed");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent", draft: "deploy the thing" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      const alert = screen.getByRole("alert", { name: "not sent" });
      expect(alert.textContent).toContain("Your message was not sent");
      expect(alert.textContent).toContain("deploy the thing");
    });

    it("belongs to its own session and nobody else's", () => {
      const store = createSessionStore(); seed(store, "app-managed");
      store.getState().setSendFailure("s-other", { sessionId: "s-other", what: "Your message was not sent" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
    });

    it("can be dismissed", () => {
      const store = createSessionStore(); seed(store, "app-managed");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent" });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      fireEvent.click(screen.getByText("Dismiss"));

      expect(screen.queryByRole("alert", { name: "not sent" })).toBeNull();
      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });
  });
});
