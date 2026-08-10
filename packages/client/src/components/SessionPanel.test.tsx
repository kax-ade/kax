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

      const alert = screen.getByRole("alert", { name: "message not sent" });
      expect(alert.textContent).toContain("Your message was not sent");
      expect(alert.textContent).toContain("deploy the thing");
    });

    it("belongs to its own session and nobody else's", () => {
      const store = createSessionStore(); seed(store, "app-managed");
      store.getState().setSendFailure("s-other", { sessionId: "s-other", what: "Your message was not sent" });

      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      expect(screen.queryByRole("alert", { name: "message not sent" })).toBeNull();
    });

    it("can be dismissed", () => {
      const store = createSessionStore(); seed(store, "app-managed");
      store.getState().setSendFailure("s-1", { sessionId: "s-1", what: "Your message was not sent" });
      render(<AppProvider value={{ store, controller: noop() }}><SessionPanel sessionId="s-1" /></AppProvider>);

      fireEvent.click(screen.getByText("Dismiss"));

      expect(screen.queryByRole("alert", { name: "message not sent" })).toBeNull();
      expect(store.getState().sendFailures.get("s-1")).toBeUndefined();
    });
  });
});
