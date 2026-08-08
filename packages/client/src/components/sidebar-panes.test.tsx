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
import { ExplorerSection } from "./ExplorerSection.js";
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
            Every section is hidden. Use the icons at the top of the rail to bring one back.
          </p>
        )}
        {sections.chat ? <ChatList onOpenSession={onOpenSession} /> : null}
        {sections.explorer ? <ExplorerSection onOpenSession={onOpenSession} /> : null}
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
  async createLocalFileSystem() { throw new Error("no fs"); },
  openExternal() {},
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
    class: "app-managed",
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
      session("s-2", { projectId: "p-1", machineId: "m-2", vendor: "codex", class: "human-started" }),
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
  it("shows the chat list and the projects tree by default", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("chats")).toBeDefined();
    expect(screen.getByLabelText("projects")).toBeDefined();
    expect(screen.queryByLabelText("explorer")).toBeNull();
  });

  // §10.1: the label is "Projects" while the persisted id stays "explorer". Both halves matter -
  // the rail must say Projects, and an existing user's stored preference must keep resolving.
  it("labels the section Projects on the rail while persisting it under the explorer key", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const toggle = screen.getByLabelText("toggle projects");
    expect(toggle.getAttribute("title")).toBe("Projects");
    expect(screen.queryByLabelText("toggle explorer")).toBeNull();

    await user.click(toggle);

    expect(screen.queryByLabelText("projects")).toBeNull();
    expect(store.getState().sidebarSections.explorer).toBe(false);
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections).toEqual({ chat: true, explorer: false });
  });

  // §10.2: a preference persisted under the old key still hides the renamed section.
  it("honours a persisted explorer:false written before the rename", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ sidebarSections: { chat: true, explorer: false } }));
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.queryByLabelText("projects")).toBeNull();
    expect(screen.getByLabelText("chats")).toBeDefined();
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

  it("the rail toggles a section off and on, and persists the choice", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    await user.click(screen.getByLabelText("toggle chats"));
    expect(screen.queryByLabelText("chats")).toBeNull();
    expect(store.getState().sidebarSections.chat).toBe(false);
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").sidebarSections).toEqual({ chat: false, explorer: true });

    await user.click(screen.getByLabelText("toggle chats"));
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

  it("shows the path once, in the project title, and never on a session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("active project").textContent).toContain("C:/work/cadre");
    expect(within(screen.getByLabelText("chats")).queryByText(/C:\/work\/cadre/)).toBeNull();
  });
});

describe("chat list rows", () => {
  it("groups by host and marks mirrored sessions read-only", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Studio")).toBeDefined();
    expect(within(chats).getByText("Laptop")).toBeDefined();
    expect(within(chats).getAllByLabelText("read-only")).toHaveLength(1);
    expect(within(chats).getByLabelText("codex session")).toBeDefined();
  });

  it("opens a session from its row", () => {
    const store = createSessionStore();
    seed(store);
    const { onOpenSession } = renderSidebar(store);

    fireEvent.click(screen.getByLabelText("open session Fix the transport race"));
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

      const row = screen.getByLabelText("open session Fix the transport race");
      expect(row.textContent).toContain("just now");

      const before = JSON.stringify(store.getState().sessions.get("s-1"));
      act(() => { vi.advanceTimersByTime(60_000); });

      expect(row.textContent).toContain("1m ago");
      expect(JSON.stringify(store.getState().sessions.get("s-1"))).toBe(before);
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
