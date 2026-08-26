import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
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

/**
 * The sidebar's contents, without the workbench.
 *
 * After the views cutover there is no `WorkspaceSidebar` component: the sidebar
 * is VS Code's sidebar part and this is the same pane rendered into it through a
 * portal. It renders unconditionally because the real one does: the file tree is
 * gone and Chats is the container's only view, registered
 * `canToggleVisibility: false` (`workbench/views.tsx`), so there is no hidden
 * state left for a harness to reproduce.
 *
 * What it deliberately does not test is the part machinery: the pane in its view
 * container, with a non-zero box and the right title. Those are pixel facts,
 * they live in `e2e/workbench.spec.ts`, and asserting them in jsdom would be
 * asserting nothing.
 */
function SidebarPanes({ onOpenSession }: { onOpenSession: (sessionId: string) => void }) {
  return (
    <div className="flex w-72 shrink-0 flex-col">
      <ProjectSwitcher />
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatList onOpenSession={onOpenSession} />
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
  credentials: emptyCredentialStore,
  config: emptyConfigStore,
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

// The project selection is persisted, so one test's choice would otherwise be the next test's
// starting state.
beforeEach(() => localStorage.clear());

describe("sidebar sections", () => {
  // The Projects pane is retired: it browsed sessions the chat list already shows, projects the
  // switcher already selects between, and worktrees the workspace roots are derived from.
  it("shows the chat list, and no projects tree", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByLabelText("chats")).toBeDefined();
    expect(screen.queryByLabelText("projects")).toBeNull();
    expect(screen.queryByLabelText("explorer")).toBeNull();
  });

  // The rail is a workspace switcher again (§4.1/D4): every icon in it is somewhere to go, so no
  // pane toggle of any kind belongs there. There is nothing left to toggle either - one permanent
  // section is not sections - so this asserts the absence rather than a relocation.
  it("offers no section toggles on the rail", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.queryByLabelText("toggle chats")).toBeNull();
    expect(screen.queryByLabelText("toggle projects")).toBeNull();
    expect(screen.queryByLabelText("toggle explorer")).toBeNull();
  });

  // A settings file written by a build that still had two sections carries a `sidebarSections` key
  // nothing reads any more. Loading one must not throw or blank the sidebar - the key is ignored,
  // and drops out of the file on the next save.
  it("loads settings left over from the two-section sidebar", () => {
    localStorage.setItem("cadre.settings", JSON.stringify({ sidebarSections: { chat: false, explorer: false } }));
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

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

});

describe("project switcher", () => {
  it("offers registered projects, inferred directories and the sessions with no path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-4", { cwd: "" })] });
    renderSidebar(store);

    await user.click(screen.getByLabelText("active workspace"));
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

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByLabelText("select project api"));

    expect(store.getState().activeProjectKey).toBe("cwd:d:/scratch/api");
    // Persisted against the *scope* it was chosen in, not as a single ungrouped key: the key alone
    // could not say which workspace it belonged to, which is how a workspace switch used to carry
    // the previous one's project into a chat list filtered to the new one.
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").selectionMemory.projects)
      .toEqual({ "local\n": "cwd:d:/scratch/api" });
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
    expect(screen.getByLabelText("active workspace").textContent).toContain("Not connected");
    expect(screen.getByLabelText("active workspace").textContent).not.toContain("Nothing running yet");
  });

  it("connected with nothing registered: points at the project menu", () => {
    const store = createSessionStore();
    act(() => { store.getState().setConnection("connected"); });
    renderSidebar(store);

    expect(within(screen.getByLabelText("chats")).getByText(/no projects yet/i)).toBeDefined();
    expect(screen.getByLabelText("active workspace").textContent).toContain("Nothing running yet");
  });

  /**
   * The trigger names the two scopes and nothing else: the workspace on top, the project under it.
   *
   * The path moved into the subtitle's tooltip when the workspace took the title line, so it is still
   * shown exactly once in the sidebar - and still never per session row, which is the thing this test
   * has always been guarding. A row that repeats the checkout path buries what differs between rows.
   */
  it("names the workspace and project, keeping the path in the tooltip and off every session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const trigger = screen.getByLabelText("active workspace");
    expect(trigger.textContent).toContain("Local");
    expect(trigger.textContent).toContain("cadre");
    expect(trigger.textContent).not.toContain("C:/work/cadre");
    expect(within(trigger).getByTitle("C:/work/cadre")).toBeDefined();
    expect(within(screen.getByLabelText("chats")).queryByText(/C:\/work\/cadre/)).toBeNull();
  });
});

describe("chat list rows", () => {
  /**
   * A row's visible text, read from the list item rather than from the open button inside it.
   *
   * The timestamp is a **sibling** of that button: it has to sit to the right of the rename pencil,
   * and a button cannot contain another one. So the button's own text is the title alone, and a
   * `toContain("2m ago")` against it would fail for the arrangement rather than for the date.
   */
  function rowText(label: RegExp): string {
    return screen.getByLabelText(label).closest("li")!.textContent ?? "";
  }

  // No vendor badge on a row. It repeated the same glyph down every row of a single-vendor
  // machine, which is where it cost the most and said the least, and the title is what the reader
  // is scanning for. The vendor is still on the session's own pane.
  it("groups by host and draws no vendor icon on a row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Studio")).toBeDefined();
    expect(within(chats).getByText("Laptop")).toBeDefined();
    // Vendor-independent, rather than a list of the four `aria-label`s the deleted component knew:
    // the regression is a row that regains a badge for *any* vendor, and naming two of them would
    // pass happily the day a gemini row grew one back.
    const rows = [...chats.querySelectorAll("li button[aria-label^='open ']")];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.flatMap((row) => [...row.querySelectorAll("[role='img']")])).toEqual([]);
  });

  // The row is one line, and the order across it is title, rename pencil, age, status dot. The age
  // and the dot go at the end so both line up against the same edge down the whole list - the eye
  // runs down a column of dots looking for the red one - with the pencil beside them rather than in
  // a corner past them. The read-only badge that used to sit on a second line is gone, and so is the
  // vendor icon that used to open the first one.
  //
  // jsdom has no layout, so this asserts DOM order and the split between the button and its
  // siblings; `e2e/scenarios.spec.ts` measures that the same order comes out as pixels.
  it("puts the title in the open button, then the pencil, the age and the dot beside it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T09:02:00.000Z"));
      const store = createSessionStore();
      seed(store);
      renderSidebar(store);

      const chats = screen.getByLabelText("chats");
      expect(within(chats).queryByLabelText("read-only")).toBeNull();

      const row = within(chats).getByLabelText(/open session Fix the transport race/);
      // The button holds the title and nothing else.
      expect([...row.children].map((child) => child.textContent)).toEqual(["Fix the transport race"]);
      // The age and the dot are *siblings* of that button rather than children of it: both have to
      // sit right of the pencil, and a button cannot contain one. Asserted as the whole list item's
      // order, so the arrangement fails here if any of the three moves.
      const item = row.closest("li")!;
      expect(
        [...item.children].map(
          (child) => child.getAttribute("aria-label") ?? child.getAttribute("title") ?? child.textContent,
        ),
      ).toEqual([
        "open session Fix the transport race, running, active 2m ago",
        "rename session Fix the transport race",
        "2m ago",
        "running session",
      ]);
      // Both facts the dot and the timestamp carry are also in the row's own accessible name, which
      // an `aria-label` on the button would otherwise have hidden - and the timestamp is now
      // `aria-hidden` for the same reason, so that name is the only place it is announced.
      expect(row.getAttribute("aria-label")).toBe("open session Fix the transport race, running, active 2m ago");
      // Stated as the attribute rather than left implied by the one above: that accessible name is
      // the *only* place the age and the status are announced only while both siblings stay out of
      // the tree. Drop either `aria-hidden` and every assertion in this test still passes while a
      // screen reader reads the age twice and the status twice - Codex asked for this one.
      const [, , age, statusDot] = [...item.children];
      expect(age!.getAttribute("aria-hidden")).toBe("true");
      expect(statusDot!.getAttribute("aria-hidden")).toBe("true");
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

  /**
   * The Done styling (design §3.3): gray and struck through, and **only the title**.
   *
   * The dot and the timestamp are asserted to be untouched because that is the design's own line: a
   * session that ended in error is still an error after somebody files it, and its age is still its
   * age. The accessible name is asserted because strikethrough is a visual cue and nothing else -
   * without a word in the label, a screen reader could not tell this row from a live one.
   */
  it("renders a done session's title struck through, leaving the dot and the time alone", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("s-live", { projectId: "p-1", name: "Fix the transport race" }),
        session("s-filed", { projectId: "p-1", name: "Bump the bundle budget", status: "error", done: true }),
      ],
    });
    renderSidebar(store);

    const filed = screen.getByLabelText(/open done session Bump the bundle budget/);
    const title = within(filed).getByText("Bump the bundle budget");
    expect(title.className).toContain("line-through");
    expect(title.className).toContain("text-muted-foreground");
    // The status dot keeps the colour its own status earns it, not a muted one. Looked up on the
    // list item, since the dot sits outside the button now - past the age, at the row's own edge.
    const item = filed.closest("li")!;
    expect(within(item).getByTitle("error session").className).toContain("bg-destructive");
    // And the age is not struck through either. Asserted rather than implied: "only the title" is a
    // claim about the other two cells, so a test that reads one of them proves half of it. Taken
    // positionally, as the row-shape test above does - the list item holds the button, the pencil,
    // the age, then the dot - with the text checked so a reordering cannot make this assert about
    // the wrong cell.
    const when = [...item.children][2]!;
    expect(when.textContent).toBe("Jun 15");
    expect(when.className).not.toContain("line-through");

    const live = screen.getByLabelText(/open session Fix the transport race/);
    expect(within(live).getByText("Fix the transport race").className).not.toContain("line-through");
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

      const row = screen.getByLabelText(/open session Fix the transport race/).closest("li")!;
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

      expect(rowText(/open session Worked on recently/)).toContain("3m ago");
      expect(rowText(/open session Older daemon/)).toContain("1h ago");
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * #206: taking over a mirror must not re-date it to the moment it was attached to.
   *
   * The whole path, through the store, because that is where the fix has to live: the attach replays
   * a conversation that was last written 9 minutes ago as events the tailer stamped "now", the user
   * then takes it over in place - which emits no event of its own - and the row must still read the
   * transcript's mtime. Whether an event is a witness is decided when it *arrives*; a state change
   * afterwards cannot promote one retroactively.
   */
  it("keeps a taken-over mirror dated by its transcript, not by the attach that replayed it", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-06-15T09:30:00.000Z"));
      const store = createSessionStore();
      seed(store);
      const mirror = session("s-mirror", {
        projectId: "p-1",
        name: "Mirrored codex run",
        state: "occupied",
        startedAt: "2026-06-15T08:49:00.000Z",
        modifiedAt: "2026-06-15T09:21:00.000Z",
        lastSeq: 1,
      });
      store.getState().applyEvent({ type: "session.lifecycle", sessionId: "s-mirror", change: "created", summary: mirror });
      // The replay: every line stamped with the clock at the moment the tailer read it.
      for (const seq of [0, 1]) {
        store.getState().applyEvent({
          type: "session.event",
          sessionId: "s-mirror",
          seq,
          ts: "2026-06-15T09:30:00.000Z",
          event: { kind: "assistant_text", data: { text: `#${seq}` } },
        });
      }
      // Taken over in place: only the state changes.
      store.getState().applyEvent({
        type: "session.lifecycle",
        sessionId: "s-mirror",
        change: "created",
        summary: { ...mirror, state: "alive" },
      });
      renderSidebar(store);

      expect(rowText(/open session Mirrored codex run/)).toContain("9m ago");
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

/**
 * One thing is on screen, so one row is lit.
 *
 * The two markers are separate on purpose -- a draft id must never reach `activeSessionId`, because
 * that field is the selection memory and the wire -- so the sidebar is where they are resolved
 * against each other, and that resolution is what these cases pin.
 *
 * The class rather than a rendered colour: jsdom computes no Tailwind, and `styles.test.ts` already
 * proves these two utilities compile to real declarations. What is testable here is which row gets
 * which one.
 */
describe("chat list highlighting", () => {
  const ACTIVE = "bg-foreground/[0.16]";
  const HOVER = "hover:bg-foreground/[0.08]";

  /** The row's wash lives on the `li`, not on the button that carries the label. */
  function washOf(label: RegExp | string): string {
    return screen.getByLabelText(label).closest("li")?.className ?? "";
  }

  it("lights the open session and leaves the others at rest", () => {
    const store = createSessionStore();
    seed(store);
    // A second *named* session, because the seeded ones are untitled and would give two rows the
    // same accessible name.
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("s-1", { projectId: "p-1", name: "Fix the transport race" }),
        session("s-2", { projectId: "p-1", name: "Port the shell subsystem" }),
      ],
    });
    store.getState().setActiveSession("s-1");
    renderSidebar(store);

    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
    expect(washOf(/open session Port the shell subsystem/)).not.toContain(ACTIVE);
    // Not merely un-lit: a row at rest still has to answer the pointer.
    expect(washOf(/open session Port the shell subsystem/)).toContain(HOVER);
  });

  it("lights the draft whose pane is open", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setDraft("m-1", { text: "unsent" });
    store.getState().setActiveDraft("m-1");
    renderSidebar(store);

    expect(washOf(/unsent/)).toContain(ACTIVE);
  });

  /**
   * The case the marker exists for. Before it, opening a new chat moved nothing -- the previously
   * open session stayed lit under a pane that had nothing to do with it, and the draft's own row lit
   * up never.
   */
  it("puts the session's highlight out behind an open draft", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setActiveSession("s-1");
    store.getState().setDraft("m-1", { text: "unsent" });
    store.getState().setActiveDraft("m-1");
    renderSidebar(store);

    expect(washOf(/unsent/)).toContain(ACTIVE);
    expect(washOf(/open session Fix the transport race/)).not.toContain(ACTIVE);
  });

  /** A draft that exists but is not on screen is a row like any other. */
  it("leaves a draft row unlit when its pane is not the one showing", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setActiveSession("s-1");
    store.getState().setDraft("m-1", { text: "unsent" });
    renderSidebar(store);

    expect(washOf(/unsent/)).not.toContain(ACTIVE);
    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
  });

  /**
   * The marker is set the instant the editor says a draft tab became active, which is *before* the
   * panel mounts and mints the draft -- and it names a machine this list may not be drawing at all
   * under the current project. Neither case may put every light out: "nothing is selected" is a
   * statement, and it would be a false one.
   */
  it("keeps the session lit when the marker names a draft with no row", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setActiveSession("s-1");
    store.getState().setActiveDraft("m-1");
    renderSidebar(store);

    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
  });

  it("keeps the session lit when the marker names a machine that is not listed", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().setActiveSession("s-1");
    store.getState().setDraft("m-elsewhere", { text: "on a machine this project does not reach" });
    store.getState().setActiveDraft("m-elsewhere");
    renderSidebar(store);

    expect(screen.queryByLabelText(/on a machine this project does not reach/)).toBeNull();
    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
  });
});
