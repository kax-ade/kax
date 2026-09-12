import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { MachineSwitcher } from "./MachineSwitcher.js";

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
      <MachineSwitcher />
      <div className="flex min-h-0 flex-1 flex-col">
        <ChatList onOpenSession={onOpenSession} />
      </div>
    </div>
  );
}

/** Only the two calls these tests make are real; the rest of the surface is never reached. */
function stubController(): Controller {
  return { openSession: vi.fn(), renameSession: vi.fn(), setSessionDone: vi.fn(() => true) } as unknown as Controller;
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

/**
 * Recent, and the same instant for every row.
 *
 * The chat list hides sessions outside a horizon measured against the wall clock, so a fixture
 * pinned to a date in the repo's past is filtered out of every assertion below -- these tests are
 * about rows, not about the horizon, and the two that *are* about it set their own timestamps.
 * One shared instant rather than a fresh `Date.now()` per call, so tied rows stay in seed order.
 */
const RECENT = new Date(Date.now() - 11 * 60_000).toISOString();

function session(sessionId: string, over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId,
    machineId: "m-1",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: RECENT,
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

/**
 * What a sighted reader actually sees inside an element.
 *
 * `textContent` includes `sr-only` spans, which exist precisely so that assistive tech can reach
 * something the layout does not show. Asserting "this word is not visible" against `textContent`
 * would therefore fail on a node that renders it to nobody.
 */
function visibleText(element: HTMLElement): string {
  return [...element.querySelectorAll("span")]
    .filter((span) => !span.className.includes("sr-only"))
    .map((span) => span.textContent ?? "")
    .join(" ");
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

    /*
      The path is no longer rendered as a second line, so the ways to it that do not need a pointer
      have to be the ones that carry it. Raised in review, 2026-08-28: two projects can share a name
      and differ only by checkout, and hover is not an answer for a keyboard or screen-reader user.

      A description rather than part of the name, because that is what a path is - it qualifies the
      project rather than naming the control - and because folding it into `aria-label` would rename
      an element half this suite locates by.
    */
    const describedBy = api.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe("D:/scratch/api");
    // ...and Radix's type-to-find matches it, which it did for free while the path was rendered.
    expect(api.textContent).toContain("D:/scratch/api");
    // A pathless entry describes nothing rather than describing an empty string.
    expect(screen.getByLabelText("select project Not in project").getAttribute("aria-describedby")).toBeNull();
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
   * The trigger names **one** scope: the project, which is the thing it selects.
   *
   * It named two until 2026-08-28 - the workspace on the title line, the project under it - and the
   * workspace was the louder of the pair while being the one you change least. It is a rail's width
   * away, highlighted and named on hover, so repeating it here cost a row above a list that wants
   * the height. Demoted into this trigger's own tooltip rather than dropped.
   *
   * The path stays in that tooltip too, so it is still shown exactly once in the sidebar - and still
   * never per session row, which is the thing this test has always been guarding. A row that repeats
   * the checkout path buries what differs between rows.
   */
  it("names the project, keeping the workspace and path in the tooltip and off every session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const trigger = screen.getByLabelText("active workspace");
    /*
      Read the *visible* text specifically, not `textContent`. The trigger also carries an `sr-only`
      description (below), which is in `textContent` and on screen for nobody -- so asserting on the
      whole node would report the workspace as visible when the only thing that renders it is a
      screen reader.
    */
    expect(visibleText(trigger)).toContain("cadre");
    // The workspace is no longer *read* here, only hovered for.
    expect(visibleText(trigger)).not.toContain("Local");
    expect(visibleText(trigger)).not.toContain("C:/work/cadre");
    expect(trigger.getAttribute("title")).toBe("Local - C:/work/cadre");
    /*
      And the same sentence without a pointer. `aria-label` wins over descendant text, so a screen
      reader hears the control's name and nothing of the workspace or the path; `aria-describedby`
      adds it back after the name. Raised in review, 2026-08-28.
    */
    const describedBy = trigger.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe("Local - C:/work/cadre");
    expect(within(screen.getByLabelText("chats")).queryByText(/C:\/work\/cadre/)).toBeNull();
  });

  /*
    A project with no path at all - the bucket for sessions running outside any known directory.

    This covers the `undefined` case only. Review also raised `path: ""`, which the type permits and
    which would render a dangling separator; the guard for it is a truthiness check in
    `ProjectSwitcher`, and it is **not falsifiable from here** because nothing in `session-list`
    produces an empty string - every path is a `cwd`, a `project.path`, a checkout's path, or
    absent. Written as a guard against a shape the type allows rather than a bug anyone has hit,
    and recorded as such rather than fenced by a test that would pass either way.
  */
  it("names the workspace alone when the project has no path", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-4", { cwd: "" })] });
    renderSidebar(store);

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByLabelText("select project Not in project"));

    expect(screen.getByLabelText("active workspace").getAttribute("title")).toBe("Local");
  });
});

/*
  **Reachability is position now, not a mark** (design 2026-09-02).

  The machine row used to lead with a 6px `bg-ok` dot for *this box is reachable*, and the session
  rows one indent below still draw the same 6px `bg-ok` dot for *this chat is running*. Two unrelated
  questions answered by one identical picture, with nothing in the column to say which. So liveness
  came off the row and became the group a row is drawn in, which leaves the dot below meaning exactly
  one thing -- and that is what `chat list rows` right underneath is asserting about.

  These live here rather than in `MachineSection.test.tsx` because the categories are the *list*'s
  job: `MachineSection` renders one machine and is deliberately unable to say which group it is in.
*/
describe("machine categories", () => {
  /* Any instant will do -- nothing under test reads it, and `MachineStatusDot`'s tooltip is gone. */
  const SEEN = "2026-06-15T09:00:00.000Z";

  function seedLiveness(store: ReturnType<typeof createSessionStore>): void {
    store.getState().setMachines([
      // Deliberately not alphabetical, and deliberately not grouped: the input order is the build
      // order, and reproducing it here is what makes the assertions below about sorting rather than
      // about luck.
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: SEEN },
      { machineId: "m-2", name: "Zulu", online: false, capabilities: ["claude"], lastSeenAt: SEEN },
      { machineId: "m-3", name: "Air", online: true, capabilities: ["claude"], lastSeenAt: SEEN },
      { machineId: "m-4", name: "Bench", online: false, capabilities: ["claude"], lastSeenAt: SEEN },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    // One session per machine, so that no row is folded away by the list's own empty state and each
    // category has something to draw.
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: ["m-1", "m-2", "m-3", "m-4"].map((machineId, i) =>
        session(`s-${i + 1}`, { machineId, projectId: "p-1" }),
      ),
    });
  }

  /** The machine names inside one category, top to bottom. */
  function rowsUnder(label: string): string[] {
    const group = screen.getByRole("group", { name: label });
    return within(group).getAllByRole("heading", { level: 3 }).map((h) => {
      const name = within(h).queryByRole("button", { name: /^settings for / });
      return name?.textContent ?? "";
    });
  }

  it("stacks the roster under ONLINE and OFFLINE, alphabetical in each", () => {
    const store = createSessionStore();
    seedLiveness(store);
    renderSidebar(store);

    expect(rowsUnder("online machines")).toEqual(["Air", "Studio"]);
    expect(rowsUnder("offline machines")).toEqual(["Bench", "Zulu"]);

    // Online first, which is the half a reader can act on. Asserted as document position rather than
    // as two separate queries, because both would pass whichever way round the groups were drawn.
    const online = screen.getByRole("group", { name: "online machines" });
    const offline = screen.getByRole("group", { name: "offline machines" });
    expect(online.compareDocumentPosition(offline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  /*
    The label is drawn for sighted readers and hidden from assistive tech, which is why the visible
    text and the group's accessible name are asserted separately. It cannot be a heading: the pane is
    already an `h2` and every machine row an `h3`, so a level in between would push all of them to
    `h4` -- a churn across the whole suite in exchange for nothing a labelled group does not give.
  */
  it("writes the category out for a sighted reader without repeating it to a screen reader", () => {
    const store = createSessionStore();
    seedLiveness(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    // Both labels, because they are drawn by two separate call sites in `ChatList` and only one of
    // them being `aria-hidden` would double-speak one category and not the other.
    for (const label of ["Online", "Offline"]) {
      expect(within(chats).getByText(label).getAttribute("aria-hidden")).toBe("true");
      expect(within(chats).queryByRole("heading", { name: label })).toBeNull();
    }
  });

  /*
    An empty category draws nothing at all. The single-machine case is the common one, and a lone
    `ONLINE` heading over one row already costs a line it barely earns; an `OFFLINE` heading with
    nothing under it would spend a second line saying that nothing is wrong.
  */
  it("draws no heading for a category with nothing in it", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.getByRole("group", { name: "online machines" })).toBeDefined();
    expect(screen.queryByRole("group", { name: "offline machines" })).toBeNull();
    expect(within(screen.getByLabelText("chats")).queryByText("Offline")).toBeNull();
  });
});

describe("chat list rows", () => {
  it("groups by host, and draws no vendor icon on a session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Studio")).toBeDefined();
    expect(within(chats).getByText("Laptop")).toBeDefined();
    // The vendor badge is gone from the rows: repeated down every row of a single-vendor machine it
    // said the same thing on all of them, and the machine heading above them already says whose
    // sessions these are. The seed spans two vendors, so this would find one if either survived.
    expect(within(chats).queryByLabelText("codex session")).toBeNull();
    expect(within(chats).queryByLabelText("claude session")).toBeNull();
  });

  // The row is one line: status dot, title, time - in that order, and nothing else. The read-only
  // badge that used to sit on a second line is gone, and so is the vendor icon that used to lead the
  // title; the machine heading above the row already says which vendor it runs, and a second line
  // halved how many chats the sidebar shows.
  //
  // The dot **leads** rather than trails. Liveness is what somebody scans a conversation list for,
  // so it sits at the reader's entry point in a fixed column, and the timestamp - the one cell whose
  // width changes with its content - is the row's right edge.
  it("puts the status dot, title and time on one line in that order, with no badge or icon", () => {
    vi.useFakeTimers();
    try {
      // Two minutes after the seed, derived rather than written out - see the note on `RECENT`.
      vi.setSystemTime(new Date(Date.parse(RECENT) + 2 * 60_000));
      const store = createSessionStore();
      seed(store);
      renderSidebar(store);

      const chats = screen.getByLabelText("chats");
      expect(within(chats).queryByLabelText("read-only")).toBeNull();

      const row = within(chats).getByLabelText(/open session Fix the transport race/);
      const cells = [...row.children].map(
        (child) => child.getAttribute("aria-label") ?? child.getAttribute("title") ?? child.textContent,
      );
      expect(cells).toEqual(["running session", "Fix the transport race", "2m ago"]);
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
    // The status dot keeps the colour its own status earns it, not a muted one.
    expect(within(filed).getByTitle("error session").className).toContain("bg-destructive");
    // And the age is not struck through either. Asserted rather than implied: "only the title" is a
    // claim about the other two cells, so a test that reads one of them proves half of it. Taken
    // positionally, as the row-shape test above does - dot, title, time - with the text checked so a
    // reordering cannot make this assert about the wrong cell.
    const when = [...filed.children][2]!;
    expect(when.textContent).toBe("11m ago");
    expect(when.className).not.toContain("line-through");

    const live = screen.getByLabelText(/open session Fix the transport race/);
    expect(within(live).getByText("Fix the transport race").className).not.toContain("line-through");
  });

  it("places Pin below Rename and toggles the saved preference", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);
    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const items = await screen.findAllByRole("menuitem");
    expect(items[0]!.textContent).toBe("Rename");
    expect(items[1]!.textContent).toBe("Pin");
    await user.click(screen.getByLabelText("pin session Fix the transport race"));
    expect(Object.values(store.getState().pinnedSessions)).toEqual([true]);
    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    await user.click(screen.getByLabelText("unpin session Fix the transport race"));
    expect(store.getState().pinnedSessions).toEqual({});
  });

  it("renames a session from the row's menu", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller } = renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    await user.click(await screen.findByLabelText("rename session Fix the transport race"));
    const input = screen.getByLabelText("session name");
    await user.clear(input);
    await user.type(input, "Transport race{Enter}");

    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Transport race");
  });

  /**
   * The second way in, and the reason the menu is not a toll gate on the commonest edit.
   *
   * Asserted through the same commit path as the menu route, because the claim is not "a double
   * click opens an input" but "a double click renames": an editor that appears and then drops what
   * you type would satisfy the weaker version.
   */
  it("renames a session by double-clicking its title", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller, onOpenSession } = renderSidebar(store);

    await user.dblClick(screen.getByText("Fix the transport race"));
    // **Once**, not twice, and asserted here rather than at the end of the test: a double-click is
    // `click`, `click`, `dblclick`, both clicks bubble to the row, and `stopPropagation` on the last
    // of the three cannot retract the first two. Without this the row opened the session a second
    // time - a `session.attach` and a replay of the transcript for a session already on screen.
    expect(onOpenSession).toHaveBeenCalledTimes(1);
    expect(onOpenSession).toHaveBeenCalledWith("s-1");

    const input = screen.getByLabelText("session name");
    await user.clear(input);
    await user.type(input, "Transport race{Enter}");

    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Transport race");
  });

  /**
   * The whole gesture from the keyboard, because every other test here drives it with a pointer and
   * would pass with the menu unreachable by Tab, its items unreachable by arrow, or the editor
   * opening without focus.
   *
   * The last assertion is the one worth spelling out: closing the editor unmounts the focused
   * element, and the browser's answer to that is `document.body` - which drops a keyboard reader out
   * of the list entirely. Focus has to land back on the row it started from.
   */
  it("opens the menu, renames and comes back, all from the keyboard", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller } = renderSidebar(store);

    const trigger = screen.getByLabelText("more actions for Fix the transport race");
    trigger.focus();
    await user.keyboard("{Enter}");
    // Opening puts the keyboard on the first item, so Rename is already under it.
    const rename = await screen.findByLabelText("rename session Fix the transport race");
    expect(document.activeElement).toBe(rename);
    await user.keyboard("{Enter}");

    const input = screen.getByLabelText("session name");
    expect(document.activeElement).toBe(input);
    await user.clear(input);
    await user.type(input, "Transport race{Enter}");
    expect(controller.renameSession).toHaveBeenCalledWith("s-1", "Transport race");

    // The name the row shows is the store's, and this controller is a stub that sends nothing back,
    // so the row is still labelled with the old one - the claim under test is where the focus went.
    expect(document.activeElement).toBe(screen.getByLabelText(/open session Fix the transport race/));
  });

  /** And the way out: Escape abandons the edit and hands the keyboard back the same way. */
  it("abandons a rename on Escape, leaving the name alone and the focus on the row", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller } = renderSidebar(store);

    await user.dblClick(screen.getByText("Fix the transport race"));
    await user.type(screen.getByLabelText("session name"), "something else{Escape}");

    expect(controller.renameSession).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByLabelText(/open session Fix the transport race/));
  });

  /**
   * The editor keeps the row's shape - dot still there, input where the title was - rather than
   * replacing the `<li>` with a bare full-width field. The list not twitching mid-edit is the point,
   * and "the row you clicked is the row you are editing" is the reason.
   */
  it("edits the name in place, keeping the row's status dot", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    await user.dblClick(screen.getByText("Fix the transport race"));
    const editing = screen.getByLabelText("session name").parentElement!;
    expect(within(editing).getByTitle("running session")).toBeDefined();
    expect(within(editing).queryByLabelText("claude session")).toBeNull();
  });

  /**
   * Archive is `session.setDone` (there is no separate archive command), and its label states which
   * direction the click goes: a resting session offers `Archive`, a filed one offers `Unarchive`.
   *
   * `state: "dead"` on the first is the ordinary resting state of a conversation somebody will
   * resume tomorrow - which is exactly the session a person files - and the test below covers the
   * other half, where an agent is still executing the turn.
   */
  it("archives a session from the row's menu, and offers the way back on a filed one", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [
        session("s-rest", { projectId: "p-1", name: "Fix the transport race", state: "dead" as const }),
        session("s-filed", { projectId: "p-1", name: "Bump the bundle budget", done: true }),
      ],
    });
    const { controller } = renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const archive = await screen.findByLabelText("archive session Fix the transport race");
    expect(archive.textContent).toBe("Archive");
    await user.click(archive);
    expect(controller.setSessionDone).toHaveBeenCalledWith("s-rest", true);

    await user.click(screen.getByLabelText("more actions for Bump the bundle budget"));
    const unarchive = await screen.findByLabelText("unarchive session Bump the bundle budget");
    expect(unarchive.textContent).toBe("Unarchive");
    await user.click(unarchive);
    // Clearing `done` is allowed whatever the session is doing - it is the recovery path when a
    // filed conversation gets awakened - so this one is live in the fixture and still offered.
    expect(controller.setSessionDone).toHaveBeenCalledWith("s-filed", false);
  });

  /**
   * The menu makes the same prediction the header's Done button makes, from the same
   * `setDoneReason`: filing something that is actively editing your repo hides work in progress, so
   * the daemon refuses it and the item says so rather than sending a command known to bounce.
   */
  it("blocks archiving a session whose agent is still running, and says why", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    const { controller } = renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const archive = await screen.findByLabelText("archive session Fix the transport race");
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    expect(archive.getAttribute("title")).toContain("still running");

    /*
      Dead, but **reachable** - and refusing to both input devices.

      Radix's own `disabled` would drop the item out of the menu's roving focus *and* give it
      `pointer-events: none`, which leaves the sentence saying why reachable by neither arrow keys
      nor a hovering pointer. The two attribute assertions above would pass just the same, which is
      why the arrow keys are here: a menu opened by pointer starts with nothing highlighted, so three
      steps down have to arrive at this item rather than skipping over it to Delete.
    */
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(archive);
    await user.keyboard("{Enter}");
    expect(controller.setSessionDone).not.toHaveBeenCalled();
    // And the menu is still up. A dead item that dismisses the menu when pressed looks exactly like
    // one that did something.
    expect(screen.getByLabelText("delete session Fix the transport race")).toBeDefined();

    await user.click(archive);
    expect(controller.setSessionDone).not.toHaveBeenCalled();
  });

  /**
   * Delete is drawn and dead: no `session.delete` exists. Present rather than omitted so the menu
   * answers "can I delete this?" with "not yet" instead of with silence - and `aria-disabled` is the
   * half of that a screen reader hears, so it is what is asserted.
   */
  it("shows delete as disabled, since no command backs it yet", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const remove = await screen.findByLabelText("delete session Fix the transport race");
    expect(remove.getAttribute("aria-disabled")).toBe("true");
    expect(remove.getAttribute("title")).toBe("Deleting a session isn't supported yet");
    // The reason is *described*, not merely titled. These items set `aria-label`, and a label
    // replaces the children - so a bare `sr-only` sentence inside the item would be swallowed by
    // the very name it sits under, and a `title` alone is not a dependable announcement.
    const description = document.getElementById(remove.getAttribute("aria-describedby")!);
    expect(description?.textContent).toBe("Deleting a session isn't supported yet");
  });

  it("re-dates a row from the clock alone, with nothing in the store changing", () => {
    vi.useFakeTimers();
    try {
      // 30s after the seeded session started, so the row opens on the boundary that goes stale.
      // Derived from `RECENT` rather than written out, because the fixtures are now dated relative
      // to the wall clock: a literal instant would put the whole seed in the clock's future.
      vi.setSystemTime(new Date(Date.parse(RECENT) + 30_000));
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

      expect(screen.getByLabelText(/open session Mirrored codex run/).textContent).toContain("9m ago");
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

/**
 * The horizon, from the machine's second line down into the rows underneath it.
 *
 * The hook, the persistence and the filter are covered where they live
 * (`useMachineSessionView.test.tsx`, `session-list.test.ts`); what is only true here is the wiring
 * -- that the menu on the header line reaches the list beneath it, and that a machine emptied by
 * its own default says so instead of looking like a machine with nothing on it.
 */
describe("chat list horizon", () => {
  const OLD = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString();

  function seedAges(store: ReturnType<typeof createSessionStore>, sessions: SessionSummary[]): void {
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "session.list.result", sessions });
  }

  /*
    A right-click rather than a click, because the horizon lives in the machine's menu and that menu
    is the row's **context menu** (design 2026-08-28): the `...` that used to open it gave its slot
    back to the `+`. `menuitemradio` rather than `option` for the related reason -- it is a menu now,
    not a `Select` -- and the options are drawn flat in it, so there is no third click and no hover.

    Then Escape, and it is not optional. Radix marks the rest of the document `aria-hidden` while a
    menu is open, so without this every `getByLabelText` below looks into a hidden subtree and fails
    for a reason that has nothing to do with the horizon. The wait is on the menu being gone rather
    than on a timer -- there is no trigger left to ask.
  */
  async function chooseHorizon(
    store: ReturnType<typeof createSessionStore>,
    user: ReturnType<typeof userEvent.setup>,
    option: string,
    expected: string,
  ): Promise<void> {
    const header = screen.getByLabelText("new chat on Studio").closest("h3");
    if (header === null) throw new Error("the `+` is not on a header row");
    fireEvent.contextMenu(header, { clientX: 40, clientY: 60 });
    await user.click(await screen.findByRole("menuitemradio", { name: option }));
    // Guard: the pick landed. Without it a menu that swallowed the click would leave the cases below
    // asserting the default horizon and calling it a pass.
    expect(store.getState().machineSessionViews["m-1"]?.window).toBe(expected);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }

  it("hides a session older than the default week, and shows it again at all time", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedAges(store, [
      session("s-fresh", { name: "Fix the transport race" }),
      session("s-stale", { name: "Bump the bundle budget", startedAt: OLD, modifiedAt: OLD }),
    ]);
    renderSidebar(store);

    expect(screen.getByLabelText(/open session Fix the transport race/)).toBeDefined();
    expect(screen.queryByLabelText(/open session Bump the bundle budget/)).toBeNull();

    await chooseHorizon(store, user, "All time", "all");

    expect(screen.getByLabelText(/open session Bump the bundle budget/)).toBeDefined();
    expect(screen.getByLabelText(/open session Fix the transport race/)).toBeDefined();
  });

  /**
   * A month back still excludes a 25-day-old session's neighbour at 40 days, so this also proves the
   * middle option is wired to its own span rather than collapsing to one of the other two.
   */
  it("reaches further back at last month without reaching all the way", async () => {
    const user = userEvent.setup();
    const older = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000).toISOString();
    const store = createSessionStore();
    seedAges(store, [
      session("s-stale", { name: "Bump the bundle budget", startedAt: OLD, modifiedAt: OLD }),
      session("s-ancient", { name: "Port the shell subsystem", startedAt: older, modifiedAt: older }),
    ]);
    renderSidebar(store);

    await chooseHorizon(store, user, "Last month", "1m");

    expect(screen.getByLabelText(/open session Bump the bundle budget/)).toBeDefined();
    expect(screen.queryByLabelText(/open session Port the shell subsystem/)).toBeNull();
  });

  /**
   * Without this line a machine whose work is all older than a week reads as a machine with no
   * sessions at all -- and the count beside its name is hidden while it is expanded, so nothing else
   * on screen contradicts that.
   */
  it("says why an emptied machine is empty, and widens in one click", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedAges(store, [session("s-stale", { name: "Bump the bundle budget", startedAt: OLD, modifiedAt: OLD })]);
    renderSidebar(store);

    expect(screen.getByText("No sessions in the last 7 days")).toBeDefined();

    await user.click(screen.getByRole("button", { name: "Show all" }));

    expect(screen.getByLabelText(/open session Bump the bundle budget/)).toBeDefined();
    expect(screen.queryByText("No sessions in the last 7 days")).toBeNull();
  });

  /** An empty machine is empty; the sentence is about the horizon and would be a non-sequitur. */
  it("says nothing about the horizon on a machine that has no sessions at all", () => {
    const store = createSessionStore();
    seedAges(store, []);
    renderSidebar(store);

    expect(screen.queryByText("No sessions in the last 7 days")).toBeNull();
  });
});
