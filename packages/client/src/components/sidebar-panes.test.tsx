import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { WorkspaceRail } from "./WorkspaceRail.js";
import { ChatList } from "./ChatList.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { useSessionState } from "../react/context.js";
import { TOGGLEABLE_VIEWS } from "../workbench/sidebarViews.js";

/**
 * The sidebar's contents, without the workbench.
 *
 * After the views cutover there is no `WorkspaceSidebar` component: the sidebar
 * is VS Code's sidebar part and these are the same panes rendered into it
 * through a portal. What this harness reproduces is the *contract* between the
 * rail and the panes - a section the rail hides is not on screen - because that
 * is what these tests were written to protect and it survives the change of who
 * owns the container.
 *
 * What it deliberately does not test is the part machinery: both panes visible
 * at once, in one view container, with non-zero boxes and a working sash. Those
 * are pixel facts, they live in `e2e/workbench.spec.ts`, and asserting them in
 * jsdom would be asserting nothing.
 */
function SidebarPanes({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  const sections = useSessionState((s) => s.sidebarSections);
  const anyVisible = TOGGLEABLE_VIEWS.some((view) => sections[view.id]);
  return (
    <div className="flex w-72 shrink-0 flex-col">
      <ProjectSwitcher />
      <div className="flex min-h-0 flex-1 flex-col">
        {anyVisible ? null : (
          <p className="p-3 text-xs text-muted-foreground">
            Every section is hidden. Right-click the sidebar to bring one back.
          </p>
        )}
        {sections.chat ? <ChatList onOpenSession={onOpenSession} /> : null}
      </div>
    </div>
  );
}

/** Only the two calls these tests make are real; the rest of the surface is never reached. */
function stubController(): Controller {
  return { openSession: vi.fn(), renameSession: vi.fn() } as unknown as Controller;
}

const webPlatform: Platform = {
  kind: "web",
  hasLocalDaemon: false,
  localDaemon: null,
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive" as const,
    ...over,
  };
}

const cadreProject: ProjectInfo = {
  projectId: "p-1",
  machineId: "m-1",
  name: "cadre",
  path: "C:/work/cadre",
  vcs: {
    kind: "git",
    refKind: "branch",
    capabilities: { isolation: "none", branches: false, aheadBehind: false, merge: false, fileStatus: false, stage: false, needsConnection: false },
  },
  defaultRef: "main",
  health: "ok",
};

function seed(store: ReturnType<typeof createSessionStore>): void {
  store.getState().setMachines([
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    { machineId: "m-2", name: "Laptop", online: true, capabilities: ["codex"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: [
      session("s-1", { projectId: "p-1", name: "Fix the transport race" }),
      session("s-2", { projectId: "p-1", machineId: "m-2", vendor: "codex", state: "occupied" as const }),
      session("s-3", { cwd: "D:/scratch/api" }),
    ],
  });
}

function renderSidebar(store = createSessionStore(), controller = stubController(), onOpenSession = vi.fn(), onOpenSettings = vi.fn()) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <WorkspaceRail onOpenSettings={onOpenSettings} />
        <SidebarPanes onOpenSession={onOpenSession} />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller, onOpenSession, onOpenSettings };
}

// Section visibility and the project selection are persisted, so one test's choice would otherwise
// be the next test's starting state.
beforeEach(() => localStorage.clear());

describe("sidebar sections", () => {
  // The Projects pane is retired: it browsed sessions the chat list already shows, projects the
  // switcher already selects between, and worktrees the file tree now takes its roots from.
  it("shows the chat list, and no projects tree", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("chats")).toBeDefined();
    expect(screen.queryByLabelText("projects")).toBeNull();
    expect(screen.queryByLabelText("explorer")).toBeNull();
  });

  // The rail is a workspace switcher again (§4.1/D4): every icon in it is somewhere to go, so no
  // pane toggle of any kind belongs there. Showing and hiding Chats is VS Code's own view menu's
  // job, which is what `canToggleVisibility: true` on the registration buys.
  it("offers no section toggles on the rail", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.queryByLabelText("toggle chats")).toBeNull();
    expect(screen.queryByLabelText("toggle projects")).toBeNull();
    expect(screen.queryByLabelText("toggle explorer")).toBeNull();
  });

  // The `explorer` id is a persisted settings key. Nothing toggles it any more, but dropping it
  // from the record would rewrite every existing user's stored preferences on the next save, and
  // a settings file that loses keys silently is not a settings file anyone can trust.
  it("keeps a persisted explorer preference intact though nothing reads it", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ sidebarSections: { chat: true, explorer: false } }));
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("chats")).toBeDefined();
    expect(store.getState().sidebarSections.explorer).toBe(false);

    act(() => { store.getState().setSidebarSection("chat", false); });

    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections).toEqual({ chat: false, explorer: false });
  });

  // §10.2: settings moved out of the sidebar footer and onto the rail. The aria-label is unchanged
  // on purpose - it is how the e2e gate opens settings.
  it("opens settings from the rail", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { onOpenSettings } = renderSidebar(store);

    const button = screen.getByLabelText("open settings");
    expect(screen.getByRole("navigation", { name: "workspaces" }).contains(button)).toBe(true);

    await user.click(button);

    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  /**
   * The contract this file exists for, unchanged by the rail losing its toggle: a section the
   * *store* says is hidden is not on screen, and the choice survives a reload. What changed is
   * only who writes that flag - `AppShell`'s `onDidChangeViewVisibility` subscription now, from
   * VS Code's own show/hide, rather than a rail button.
   */
  it("hides a section the store turns off, and persists the choice", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    act(() => { store.getState().setSidebarSection("chat", false); });
    expect(screen.queryByLabelText("chats")).toBeNull();
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections).toEqual({ chat: false, explorer: true });
    expect(screen.getByText(/Every section is hidden/)).toBeDefined();

    act(() => { store.getState().setSidebarSection("chat", true); });
    expect(screen.getByLabelText("chats")).toBeDefined();
  });

  it("says so when every section is hidden", () => {
    const store = createSessionStore();
    store.getState().setSidebarSection("chat", false);
    store.getState().setSidebarSection("explorer", false);
    renderSidebar(store);

    expect(screen.getByText(/Every section is hidden/)).toBeDefined();
  });
});

describe("project switcher", () => {
  it("offers registered projects, inferred directories and the sessions with no path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-4", { cwd: "" })] });
    renderSidebar(store);

    await user.click(screen.getByLabelText("active project"));
    expect(screen.getByLabelText("select project cadre")).toBeDefined();
    const api = screen.getByLabelText("select project api");
    expect(within(api).getByText("unregistered")).toBeDefined();
    expect(screen.getByLabelText("select project Not in project")).toBeDefined();
  });

  it("scopes the chat list to the selected project and persists the selection", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Fix the transport race")).toBeDefined();

    await user.click(screen.getByLabelText("active project"));
    await user.click(screen.getByLabelText("select project api"));

    expect(store.getState().activeProjectKey).toBe("cwd:d:/scratch/api");
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").activeProjectKey).toBe("cwd:d:/scratch/api");
    expect(within(screen.getByLabelText("chats")).queryByText("Fix the transport race")).toBeNull();
  });

  /**
   * Emptiness before the socket is open is not a fact about the daemon. Both panes used to report
   * one anyway - the chat list told a first-run user to add a project, and the switcher said
   * "Nothing running yet" - from a client that had been told nothing at all.
   */
  it("says it is not connected rather than reporting an empty daemon", () => {
    const store = createSessionStore(); // never connected, nothing seeded
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).queryByText(/no projects yet/i)).toBeNull();
    expect(within(chats).getByLabelText(/chats unavailable/i).textContent).toMatch(/not connected/i);
    expect(screen.getByLabelText("active project").textContent).toContain("Not connected");
    expect(screen.getByLabelText("active project").textContent).not.toContain("Nothing running yet");
  });

  it("connected with nothing registered: points at the project menu", () => {
    const store = createSessionStore();
    act(() => { store.getState().setConnection("connected"); });
    renderSidebar(store);

    expect(within(screen.getByLabelText("chats")).getByText(/no projects yet/i)).toBeDefined();
    expect(screen.getByLabelText("active project").textContent).toContain("Nothing running yet");
  });

  it("shows the path once, in the project title, and never on a session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("active project").textContent).toContain("C:/work/cadre");
    expect(within(screen.getByLabelText("chats")).queryByText(/C:\/work\/cadre/)).toBeNull();
  });
});

describe("chat list rows", () => {
  it("groups by host and keeps the vendor icon", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Studio")).toBeDefined();
    expect(within(chats).getByText("Laptop")).toBeDefined();
    expect(within(chats).getByLabelText("codex session")).toBeDefined();
  });

  // The row is one line: icon, title, time, status dot - in that order, and nothing else. The
  // read-only badge that used to sit on a second line is gone; the vendor icon and the class-free
  // title already say what the row is, and a second line halved how many chats the sidebar shows.
  it("puts title, time and status dot on one line, time before the dot, with no badge", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T09:02:00.000Z"));
      const store = createSessionStore();
      seed(store);
      renderSidebar(store);

      const chats = screen.getByLabelText("chats");
      expect(within(chats).queryByLabelText("read-only")).toBeNull();

      const row = within(chats).getByLabelText(/open session Fix the transport race/);
      const cells = [...row.children].map(
        (child) => child.getAttribute("aria-label") ?? child.getAttribute("title") ?? child.textContent,
      );
      expect(cells).toEqual(["claude session", "Fix the transport race", "2m ago", "running session"]);
      // Both facts the dot and the timestamp carry are also in the row's own accessible name, which
      // an `aria-label` on the button would otherwise have hidden.
      expect(row.getAttribute("aria-label")).toBe("open session Fix the transport race, running, active 2m ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a session from its row", () => {
    const store = createSessionStore();
    seed(store);
    const { onOpenSession } = renderSidebar(store);

    fireEvent.click(screen.getByLabelText(/open session Fix the transport race/));
    expect(onOpenSession).toHaveBeenCalledWith("s-1");
  });

  it("renames a session from the row", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller } = renderSidebar(store);

    await user.click(screen.getByLabelText("rename session Fix the transport race"));
    const input = screen.getByLabelText("session name");
    await user.clear(input);
    await user.type(input, "Transport race{Enter}");

    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Transport race");
  });

  it("re-dates a row from the clock alone, with nothing in the store changing", () => {
    vi.useFakeTimers();
    try {
      // 30s after the seeded session started, so the row opens on the boundary that goes stale.
      vi.setSystemTime(new Date("2026-06-15T09:00:30.000Z"));
      const store = createSessionStore();
      seed(store);
      renderSidebar(store);

      const row = screen.getByLabelText(/open session Fix the transport race/);
      expect(row.textContent).toContain("just now");

      const before = JSON.stringify(store.getState().sessions.get("s-1"));
      act(() => { vi.advanceTimersByTime(60_000); });

      expect(row.textContent).toContain("1m ago");
      expect(JSON.stringify(store.getState().sessions.get("s-1"))).toBe(before);
    } finally {
      vi.useRealTimers();
    }
  });

  // The point of the daemon-supplied field: a mirrored session this client has never attached to
  // was started days ago and worked on minutes ago, and the row must say the latter.
  it("dates a row from the daemon's modifiedAt, and from startedAt when an older daemon omits it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T09:05:00.000Z"));
      const store = createSessionStore();
      seed(store);
      store.getState().applyEvent({
        type: "session.list.result",
        sessions: [
          session("s-modern", {
            projectId: "p-1", name: "Worked on recently",
            startedAt: "2026-06-12T09:00:00.000Z", modifiedAt: "2026-06-15T09:02:00.000Z",
          }),
          session("s-legacy", {
            projectId: "p-1", name: "Older daemon", startedAt: "2026-06-15T08:05:00.000Z",
          }),
        ],
      });
      renderSidebar(store);

      expect(screen.getByLabelText(/open session Worked on recently/).textContent).toContain("3m ago");
      expect(screen.getByLabelText(/open session Older daemon/).textContent).toContain("1h ago");
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs no clock while the chat section is hidden", () => {
    vi.useFakeTimers();
    try {
      const store = createSessionStore();
      seed(store);
      renderSidebar(store);
      const withChat = vi.getTimerCount();

      act(() => { store.getState().setSidebarSection("chat", false); });
      // React runs an unmount's effect cleanup from a scheduled task, not inline with the state
      // change, so `getTimerCount()` read straight after the `act` above can still see the interval
      // this test is asserting is gone. Whether it does is environment-dependent - it does not on
      // Windows and does on Linux, where this failed the first time CI ran the suite there. Draining
      // the zero-delay tasks settles the unmount; it cannot mask a real leak, because the clock is a
      // 30 s interval that advancing by 0 would not retire.
      act(() => { vi.advanceTimersByTime(0); });

      expect(screen.queryByLabelText("chats")).toBeNull();
      expect(vi.getTimerCount()).toBe(withChat - 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("titles a session with no name from its first user message", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({
      type: "session.event",
      sessionId: "s-2",
      seq: 0,
      ts: "2026-06-15T09:02:00.000Z",
      event: { kind: "user_message", data: { text: "Mirror the codex run" } },
    });
    renderSidebar(store);

    expect(within(screen.getByLabelText("chats")).getByText("Mirror the codex run")).toBeDefined();
  });
});
