import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectInfo, SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { DEFAULT_MACHINE_SESSION_VIEW } from "../store/machineSessionView.js";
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
 * Two components rather than one, and the split is the scope chain: the switcher
 * picks the **machine**, the list draws that machine's sessions under the
 * **projects** they run in. They are siblings in the real window too and neither
 * can pass the other its answer - both read `useMachineRoster` - so a harness
 * that rendered only one of them could not test the wiring between them, which
 * is most of what this file is about.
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

/**
 * Two machines, three sessions, and the sidebar pointed at the first of them.
 *
 * The selection is stated rather than left to the fallback, and that is new: since 2026-09-12 the
 * list shows **one machine**, and `resolveActiveMachine` stands in the alphabetically first *online*
 * box when nothing is stored -- which is `Laptop`, not the `Studio` every fixture below is written
 * against. Saying so here keeps these cases about rows; which machine an unset client falls back to
 * is `sidebar-tree.test.ts`'s question and it answers it directly.
 *
 * All three sessions run on `m-1` and two of them carry **different vendors**. That is what keeps
 * "no vendor icon on a row" falsifiable now that one list is one machine: both vendors are drawn
 * under one heading, so a badge that survived anywhere would be found.
 */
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
      session("s-2", { projectId: "p-1", vendor: "codex", state: "occupied" as const }),
      session("s-3", { cwd: "D:/scratch/api" }),
    ],
  });
  // An install that upgraded and kept the unregistered folder it was showing (#944). A fresh one
  // would list no inferred directory at all, and these cases are about how one is drawn.
  store.getState().keepLocalFolders(["cwd:d:/scratch/api"]);
  store.getState().setActiveMachineId("m-1");
}

/**
 * A four-machine roster, two of each liveness, for the switcher's own ordering.
 *
 * It outlived the ONLINE / OFFLINE headings it was written for: those categories were the chat
 * list's structure until 2026-09-12, and the ordering they carried moved into the switcher's menu
 * rather than being dropped. No machine is selected here, deliberately -- these cases read the
 * roster, and pinning a selection would only decide which entry draws a tick.
 */
function seedLiveness(store: ReturnType<typeof createSessionStore>): void {
  /* Any instant will do -- nothing under test reads it. */
  const SEEN = "2026-06-15T09:00:00.000Z";
  store.getState().setMachines([
    // Deliberately not alphabetical, and deliberately not grouped: the input order is the build
    // order, and reproducing it here is what makes the assertions about sorting rather than luck.
    { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: SEEN },
    { machineId: "m-2", name: "Zulu", online: false, capabilities: ["claude"], lastSeenAt: SEEN },
    { machineId: "m-3", name: "Air", online: true, capabilities: ["claude"], lastSeenAt: SEEN },
    { machineId: "m-4", name: "Bench", online: false, capabilities: ["claude"], lastSeenAt: SEEN },
  ]);
  store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
  // One session per machine, so no row is folded away by a list that has nothing to show for it.
  store.getState().applyEvent({
    type: "session.list.result",
    sessions: ["m-1", "m-2", "m-3", "m-4"].map((machineId, i) =>
      session(`s-${i + 1}`, { machineId, projectId: "p-1" }),
    ),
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

// The machine selection and the pins are both persisted, so one test's choice would otherwise be
// the next test's starting state.
beforeEach(() => localStorage.clear());


/**
 * The tooltip a control shows, read by focusing it: a focus opens the label at once (a pointer waits
 * out a delay), and the sidebar's buttons tooltip through `ui/tooltip` rather than a native `title`.
 */
function tooltipOf(control: HTMLElement): string {
  act(() => control.focus());
  // The newest: a label the previous call blurred is still inside its short hide delay.
  const text = screen.getAllByRole("tooltip").at(-1)?.textContent ?? "";
  act(() => control.blur());
  return text;
}

describe("sidebar sections", () => {
  // The Projects pane is retired: it browsed sessions the chat list already shows, projects that
  // are now its own group headings, and worktrees the workspace roots are derived from.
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

/**
 * The top switcher box, which selects a **machine** now (design 2026-09-12).
 *
 * The project it used to select moved *down* into the list as a group heading, so half of what this
 * block used to assert about a dropdown is asserted about `<h3>`s below - and the cases that were
 * only ever about choosing a project are gone with the control that chose one. What stays the same
 * is the shape of the claims: the box names exactly one scope, it says why it is empty rather than
 * claiming emptiness it cannot verify, and the path is shown once in the sidebar and never per row.
 */
describe("machine switcher", () => {
  /** Each roster entry in the open menu, top to bottom: the name, and the liveness word beside it. */
  /**
   * Read by `data-slot`, not by span position.
   *
   * The row grew an access mark in front of the name, and positional indexing reported the mark's
   * empty wrapper as the machine's name -- a test that broke on a change it had no opinion about.
   * The slots are the same convention the retired machine row used for its own cells.
   */
  function rosterEntries(): { name: string; liveness: string }[] {
    return screen.getAllByLabelText(/^show /).map((item) => ({
      name: item.querySelector("[data-slot='name']")?.textContent ?? "",
      liveness: item.querySelector("[data-slot='liveness']")?.textContent ?? "",
    }));
  }

  /*
    Registered projects, inferred directories and the pathless bucket all still appear - as headings
    in the list rather than as rows in a dropdown, which is the whole of the swap. Asserted as an
    ordered array rather than three lookups, because the three kinds sharing one heading level is
    exactly what could regress into a dropdown-era special case for one of them.

    What is *not* asserted any more is the `unregistered` badge: it was a mark on a switcher row and
    the switcher no longer lists projects. Nothing renders it today.
  */
  it("heads a group for every registered project, inferred directory and pathless session", () => {
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({ type: "session.list.result", sessions: [session("s-4", { cwd: "" })] });
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getAllByRole("heading", { level: 3 }).map((h) => within(h).getByRole("button", { expanded: true }).textContent))
      .toEqual(["api", "cadre", "Not in project"]);
  });

  /**
   * The path, said once, where a project's *several* paths can be said at all.
   *
   * `ProjectSwitcher` carried it as a description on a dropdown row, because a row per session was
   * the wrong place for it - and it argued its own replacement: a project owns its checkout plus
   * every worktree cut from it, so one line under one name was never going to be the whole answer.
   * The card on the heading is that place, and this asserts both halves: the card has it, and no
   * session row does.
   */
  it("says the path on the group's card, and on no session row", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).queryByText(/C:\/work\/cadre/)).toBeNull();

    // Hovered, not clicked: a click on the name folds the project now, and the card opens on rest.
    await user.hover(within(chats).getByRole("button", { name: "cadre", expanded: true }));

    // In the popover, which Radix portals outside the section above - hence `screen`, not `chats`.
    expect(await screen.findByTitle("C:/work/cadre", undefined, { timeout: 2000 })).toBeDefined();
  });

  /**
   * Choosing a machine re-scopes the list, and is remembered.
   *
   * This is what the retired "scopes the chat list to the selected project" case became: the axis
   * the switcher selects on is the machine now, so the same claim is made about the same control
   * with the other scope in it. Both directions are asserted - the machine that left is gone, the
   * machine that arrived is drawn - because a list that simply emptied would satisfy the first half.
   */
  it("scopes the chat list to the selected machine and persists the selection", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-far", { machineId: "m-2", projectId: "p-1", name: "Port the shell subsystem" })],
    });
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).getByText("Fix the transport race")).toBeDefined();
    expect(within(chats).queryByText("Port the shell subsystem")).toBeNull();

    await user.click(screen.getByLabelText("Switch machine"));
    await user.click(await screen.findByLabelText("show Laptop"));

    expect(store.getState().activeMachineId).toBe("m-2");
    // Persisted against the *scope* it was chosen in, not as a single ungrouped key: the id alone
    // could not say which workspace it belonged to, which is how a workspace switch used to carry
    // the previous one's selection into a sidebar showing the new one.
    expect(JSON.parse(localStorage.getItem("cadre.settings") ?? "{}").selectionMemory.machines)
      .toEqual({ "local\n": "m-2" });
    expect(within(screen.getByLabelText("chats")).getByText("Port the shell subsystem")).toBeDefined();
    expect(within(screen.getByLabelText("chats")).queryByText("Fix the transport race")).toBeNull();
  });

  /**
   * Liveness is a word per entry now, not a pair of headings over the list.
   *
   * The ONLINE / OFFLINE categories existed because the roster *was* the list; with the roster
   * folded into a menu a reader opens to pick one box, eleven rows under two headings is a heavier
   * structure than eleven rows that each say where they stand. The ordering survives the move -
   * online first, alphabetical within each - and it is the half worth keeping, because "which of
   * these can I act on" is still the question the menu is opened with.
   */
  it("orders the roster online first and alphabetically, marking each entry's liveness", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedLiveness(store);
    renderSidebar(store);

    await user.click(screen.getByLabelText("Switch machine"));

    await screen.findAllByLabelText(/^show /);
    expect(rosterEntries()).toEqual([
      { name: "Air", liveness: "online" },
      { name: "Studio", liveness: "online" },
      { name: "Bench", liveness: "offline" },
      { name: "Zulu", liveness: "offline" },
    ]);
  });

  /** And the headings they replaced are gone from the list, rather than drawn empty over one group. */
  it("stacks no ONLINE or OFFLINE headings over the chats", () => {
    const store = createSessionStore();
    seedLiveness(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(screen.queryByRole("group", { name: "online machines" })).toBeNull();
    expect(screen.queryByRole("group", { name: "offline machines" })).toBeNull();
    expect(within(chats).queryByText("Online")).toBeNull();
    expect(within(chats).queryByText("Offline")).toBeNull();
  });

  /**
   * Emptiness before the socket is open is not a fact about the daemon. Both panes used to report
   * one anyway - the chat list told a first-run user to add a project, and the switcher said
   * "Nothing running yet" - from a client that had been told nothing at all. The sentence the
   * switcher would otherwise show is "No machines yet" now, and it is the same mistake in the new
   * scope: a roster nobody has sent is not an empty roster.
   */
  it("says it is not connected rather than reporting an empty daemon", () => {
    const store = createSessionStore(); // never connected, nothing seeded
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    expect(within(chats).queryByText(/no projects yet/i)).toBeNull();
    expect(within(chats).getByLabelText(/chats unavailable/i).textContent).toMatch(/not connected/i);
    expect(screen.getByLabelText("Switch machine").textContent).toContain("Not connected");
    expect(screen.getByLabelText("Switch machine").textContent).not.toContain("No machines yet");
  });

  it("connected with nothing registered: points at the machine menu", () => {
    const store = createSessionStore();
    act(() => { store.getState().setConnection("connected"); });
    renderSidebar(store);

    expect(within(screen.getByLabelText("chats")).getByText(/no projects yet/i)).toBeDefined();
    expect(screen.getByLabelText("Switch machine").textContent).toContain("No machines yet");
  });

  /**
   * The trigger names **one** scope: the machine, which is the thing it selects.
   *
   * It named two until 2026-08-28 - the workspace on the title line, the scope under it - and the
   * workspace was the louder of the pair while being the one you change least. It is a rail's width
   * away, highlighted and named on hover, so repeating it here cost a row above a list that wants
   * the height. Demoted into this trigger's own tooltip rather than dropped, and the tooltip reads
   * `workspace - machine` now that the machine is what the box selects.
   *
   * The **path** is what left this trigger: a machine has none, and a project has as many as it has
   * worktrees. It moved onto the group's card (above), which is the one surface that can say all of
   * them - and it is still never on a session row, which is the thing this test has always been
   * guarding. A row that repeats the checkout path buries what differs between rows.
   */
  it("names the machine, keeping the workspace in the tooltip and the path off every session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const trigger = screen.getByLabelText("Switch machine");
    /*
      Read the *visible* text specifically, not `textContent`. The trigger also carries an `sr-only`
      description (below), which is in `textContent` and on screen for nobody -- so asserting on the
      whole node would report the workspace as visible when the only thing that renders it is a
      screen reader.
    */
    expect(visibleText(trigger)).toContain("Studio");
    // The workspace is no longer *read* here, only hovered for.
    expect(visibleText(trigger)).not.toContain("Local");
    expect(visibleText(trigger)).not.toContain("C:/work/cadre");
    expect(tooltipOf(trigger)).toBe("Local - Studio");
    /*
      And the same sentence without a pointer. `aria-label` wins over descendant text, so a screen
      reader hears the control's name and nothing of the workspace; `aria-describedby` adds it back
      after the name. Raised in review, 2026-08-28.
    */
    const describedBy = trigger.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe("Local - Studio");
    expect(within(screen.getByLabelText("chats")).queryByText(/C:\/work\/cadre/)).toBeNull();
  });

  /*
    Nothing to name on the right of the separator - the state a client in a workspace with no roster
    is in, and the one the dangling separator would show up in.

    It used to be reached through a project with no path; a machine has no path to be missing, so
    the case that remains is the machine itself being absent. Which makes it *more* reachable than
    before rather than less: an empty roster is the first thing a fresh install sees, where the
    pathless project was a shape the type permitted and `session-list` never produced.
  */
  it("names the workspace alone when there is no machine to name", () => {
    const store = createSessionStore();
    act(() => { store.getState().setConnection("connected"); });
    renderSidebar(store);

    expect(tooltipOf(screen.getByLabelText("Switch machine"))).toBe("Local");
  });
});

describe("a very long session title (#976)", () => {
  const LONG = `Fix the transport race ${"and audit every place the socket is replaced ".repeat(50)}`.slice(0, 2000);

  function seedTitle(store: ReturnType<typeof createSessionStore>, name: string): void {
    seed(store);
    store.getState().applyEvent({
      type: "session.lifecycle",
      sessionId: "s-1",
      change: "created",
      summary: { ...store.getState().sessions.get("s-1")!, name },
    });
  }

  /** Focus the row, which is the keyboard half of the card's hover contract, and wait out its delay. */
  async function openCard(): Promise<HTMLElement> {
    act(() => { screen.getByLabelText(/^open session Fix the transport race/).focus(); });
    return await screen.findByLabelText(/^details for Fix the transport race/, undefined, { timeout: 2000 });
  }

  it("clamps the title on the session card to three lines", async () => {
    const store = createSessionStore();
    seedTitle(store, LONG);
    renderSidebar(store);

    const title = (await openCard()).querySelector<HTMLElement>("[data-session-card-title]")!;
    expect(title.className).toContain("line-clamp-3");
    // Clamped, not cut: the whole text is still in the DOM for selection and assistive tech.
    expect(title.textContent).toBe(LONG);
  });

  it("renders a short title on the card whole", async () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const title = (await openCard()).querySelector<HTMLElement>("[data-session-card-title]")!;
    expect(title.textContent).toBe("Fix the transport race");
  });

  it("cuts the tooltip on the row's Pin and Archive", () => {
    const store = createSessionStore();
    seedTitle(store, LONG);
    renderSidebar(store);

    const pin = tooltipOf(screen.getByLabelText(/^pin session Fix the transport race/));
    expect(Array.from(pin).length).toBeLessThanOrEqual(200);
    expect(pin.startsWith("pin session Fix the transport race")).toBe(true);
    expect(pin.endsWith("…")).toBe(true);
    // Archive on a running session carries its refusal instead of the label; short either way.
    const archive = tooltipOf(screen.getByLabelText(/^archive session Fix the transport race/));
    expect(Array.from(archive).length).toBeLessThanOrEqual(200);
  });

  it("keeps a short title's tooltip byte-identical", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const pin = screen.getByLabelText(/^pin session Fix the transport race/);
    expect(tooltipOf(pin)).toBe(pin.getAttribute("aria-label"));
  });
});

describe("chat list rows", () => {
  it("groups by project, and draws no vendor icon on a session row", () => {
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    const chats = screen.getByLabelText("chats");
    // The headings are the projects the sessions run in, not the machines that run them: the
    // machine is one scope up, in the switcher, and is named once there instead of once per group.
    expect(within(chats).getByRole("button", { name: "cadre", expanded: true })).toBeDefined();
    expect(within(chats).getByRole("button", { name: "api", expanded: true })).toBeDefined();
    expect(within(chats).queryByText("Studio")).toBeNull();
    expect(within(chats).queryByText("Laptop")).toBeNull();
    // The vendor badge is gone from the rows: repeated down every row of a single-vendor machine it
    // said the same thing on all of them, and the session's own header already says which vendor it
    // runs. The seed spans two vendors on this machine, so this would find one if either survived.
    expect(within(chats).queryByLabelText("codex session")).toBeNull();
    expect(within(chats).queryByLabelText("claude session")).toBeNull();
  });

  // Keep the row on one line; the provider logo shares the timestamp's trailing column.
  //
  // The dot **leads** rather than trails. Liveness is what somebody scans a conversation list for,
  // so it sits at the reader's entry point in a fixed column, and the timestamp - the one cell whose
  // width changes with its content - is the row's right edge.
  it("puts status, title, provider and time on one line without a read-only badge", () => {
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
      const cells = [...row.children].filter((child) => !child.classList.contains("sr-only")).map(
        (child) => child.getAttribute("aria-label") ?? child.getAttribute("title") ?? child.textContent,
      );
      expect(cells).toEqual(["Claude", "Fix the transport race", "2m ago"]);
      const provider = row.querySelector("[data-session-provider]")!;
      expect(provider.querySelector("[data-provider-icon]")?.getAttribute("data-provider-icon")).toBe("claude");
      expect(provider.querySelector("[data-session-status-dot] > span")?.getAttribute("title")).toBe("running session");
      expect(row.querySelector("[data-session-time]")?.textContent).toBe("2m ago");
      const descriptions = (row.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent);
      expect(descriptions).toContain("Claude");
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
  /**
   * A heading draws one batch and offers the rest, with **how many** the rest is.
   *
   * The count is the decision: "Load more" alone leaves a reader unable to tell two more from two
   * hundred, which is exactly what they are choosing about.
   */
  it("draws one batch of chats and offers the rest by name", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: Array.from({ length: 14 }, (_, i) =>
        session(`s-${i}`, { projectId: "p-1", name: `Chat number ${i}` })),
    });
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    const rows = () => screen.queryAllByLabelText(/^open session /);
    expect(rows()).toHaveLength(10);
    await user.click(screen.getByRole("button", { name: "show 4 more chats in cadre" }));
    expect(rows()).toHaveLength(14);
    // Nothing left to offer, so nothing is offered: the button is the remainder, not a permanent
    // footer on every group.
    expect(screen.queryByRole("button", { name: /more chats in/ })).toBeNull();
  });

  /**
   * Pressing for more **lands the keyboard on the first row that arrived**.
   *
   * The button unmounts when it reveals the last batch, so a reader who pressed Enter on it lost
   * their place on `<body>` at the exact moment they acted. Moving focus into the new rows fixes
   * that and is the better answer anyway: it is what they asked to see, and focus arriving on a row
   * is what *announces* that the rows appeared -- a button quietly relabelling itself does not.
   */
  it("puts the keyboard on the first chat of the batch it just revealed", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    // Fifteen, so the press reveals the *last* batch and the button it was pressed from goes away.
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: Array.from({ length: 15 }, (_, i) =>
        session(`s-${i}`, { projectId: "p-1", name: `Chat number ${i}`, startedAt: RECENT })),
    });
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    await user.click(screen.getByRole("button", { name: "show 5 more chats in cadre" }));

    expect(screen.queryByRole("button", { name: /more chats in/ })).toBeNull();
    const rows = screen.getAllByLabelText(/^open session /);
    expect(rows).toHaveLength(15);
    // The eleventh row: the first of the batch that just arrived, counting from the ten already up.
    expect(document.activeElement).toBe(rows[10]);
  });

  /**
   * The batch size is the machine's, and changing it **re-scales what is already shown**.
   *
   * Counted in batches rather than in rows for exactly this: a reader who has pressed Load more
   * twice has asked for three batches of looking, and asking for bigger batches should give them
   * more of it rather than freezing them at the old total.
   */
  it("re-scales an expanded group when the batch size changes", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: Array.from({ length: 60 }, (_, i) =>
        session(`s-${i}`, { projectId: "p-1", name: `Chat number ${i}` })),
    });
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    await user.click(screen.getByRole("button", { name: "show 50 more chats in cadre" }));
    expect(screen.queryAllByLabelText(/^open session /)).toHaveLength(20);

    act(() => {
      store.getState().setMachineSessionView("m-1", { sort: "activity", window: "7d", groupBy: "project", pageSize: 25 });
    });
    expect(store.getState().machineSessionViews["m-1"]?.pageSize).toBe(25);
    // Two batches, at the new size.
    expect(screen.queryAllByLabelText(/^open session /)).toHaveLength(50);
  });

  /**
   * A machine whose only conversations are filed says **where they went**, not that it has none.
   *
   * `noSessions` and `1 archived` are two sentences about the same machine, and one of them is
   * false: the emptiness key predates archiving and means "this machine holds nothing". The count
   * is the honest answer for this state, and it is the one that tells the reader what to do next.
   */
  it("does not call a machine empty when everything on it is archived", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    /*
      **No registered project**, and the filed conversation in a folder nobody claimed.

      That combination is what makes the contradiction reachable at all: a registered project draws
      an empty group whether or not anything is running in it -- that is where the `+` for its first
      chat lives -- so `groups.length === 0` is only true for a machine whose work is all inferred
      from cwds. Which is the ordinary state of a machine nobody has set up, and exactly the reader
      most likely to meet the wrong sentence.
    */
    store.getState().applyEvent({ type: "project.list.result", projects: [] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-filed", { cwd: "D:/scratch/loose", name: "Bump the bundle budget", done: true })],
    });
    // Kept by an install that upgraded (#944): a fresh one lists no inferred folder to be empty.
    store.getState().keepLocalFolders(["cwd:d:/scratch/loose"]);
    store.getState().setActiveMachineId("m-1");
    store.getState().setConnection("connected");
    renderSidebar(store);

    expect(screen.getByText("1 archived")).toBeTruthy();
    expect(screen.queryByText("No sessions in this project")).toBeNull();
  });

  /**
   * An upgraded install's kept folder (#944) looks exactly like a project, so turning **Auto register**
   * off by hand hides it: off means the workspace holds only what was created or imported.
   */
  it("hides an upgraded install's kept folders once auto register is turned off", () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [] });
    // Upgraded after this conversation was written, so its folder is kept as the daemon reports it;
    // and, as an upgrade does, with the switch off but never touched.
    store.setState({ localKeptBefore: "9999-12-31T00:00:00.000Z", autoRegisterFolders: false, autoRegisterChosen: false });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-kept", { cwd: "D:/scratch/loose", name: "Bump the bundle budget" })],
    });
    store.getState().setActiveMachineId("m-1");
    store.getState().setConnection("connected");
    renderSidebar(store);
    // Untouched, the upgrade keeps it.
    expect(store.getState().autoRegisterChosen).toBe(false);
    expect(screen.queryByText("Bump the bundle budget")).not.toBeNull();

    act(() => store.getState().setAutoRegisterFolders(false));
    expect(screen.queryByText("Bump the bundle budget")).toBeNull();
    // Nor is a folder reported afterwards kept behind the switch's back.
    act(() => store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-later", { cwd: "D:/scratch/other", name: "Trim the lockfile" })],
    }));
    expect(store.getState().localKeptFolders).toEqual(["cwd:d:/scratch/loose"]);
    expect(screen.queryByText("Trim the lockfile")).toBeNull();
  });

  /**
   * **An archived conversation is not in the list at all**, which is what filing one now means.
   *
   * This case used to assert the opposite and was right to: `done` was a *sink*, so the row stayed
   * where its own recency put it, greyed and struck through. The strike-through styling still
   * exists -- a session can be filed while its tab is open, and that surface still says so -- but
   * the sidebar is no longer where anybody meets it. What is asserted instead is the absence, and
   * the count that replaces it. Where the row went is `ArchivedPage`.
   */
  it("keeps an archived session out of the list, and says how many went there", () => {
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
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    expect(screen.queryByText("Bump the bundle budget")).toBeNull();
    expect(screen.getByLabelText(/open session Fix the transport race/)).toBeTruthy();
    // The one thing on screen saying the archive is not empty. Without it the row simply vanishes,
    // and a reader cannot tell filing from losing.
    expect(screen.getByText("1 archived")).toBeTruthy();
  });

  /*
    `getAllByLabelText(...)[0]` on the way back, and the plural is the behaviour rather than a
    workaround: a pinned session is **hoisted into the band above the groups and left in its group**
    (see the case below), so from the second click onwards there are two rows carrying this menu.
    The first is the band's, which is the one a reader who just pinned it is looking at.
  */
  it("places Pin below Rename and toggles the saved preference", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);
    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const items = await screen.findAllByRole("menuitem");
    expect(items[0]!.textContent).toBe("Rename");
    expect(items[1]!.textContent).toBe("Pin");
    await user.click(await screen.findByRole("menuitem", { name: "pin session Fix the transport race" }));
    expect(Object.values(store.getState().pinnedSessions)).toEqual([true]);
    await user.click(screen.getAllByLabelText("more actions for Fix the transport race")[0]!);
    await user.click(await screen.findByRole("menuitem", { name: "unpin session Fix the transport race" }));
    expect(store.getState().pinnedSessions).toEqual({});
  });

  /**
   * Where a pinned session goes: up into a band of its own, **without leaving its group**.
   *
   * It used to sort to the top of its machine's list, which said "recent" in a list ordered by
   * recency and so said nothing. A band says it in structure instead. Staying in the group as well
   * is the deliberate half: a pin is a shortcut, not a move, and lifting the row out would also make
   * the group's own count disagree with the rows under it.
   *
   * The band draws nothing at all when nothing is pinned, which is what keeps a fresh install
   * looking exactly as it did before pinning existed - asserted first, so the absence is a state
   * this case saw rather than an assumption it started from.
   */
  it("hoists a pinned session into a band of its own, and draws no band when nothing is pinned", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    expect(screen.queryByLabelText("pinned sessions")).toBeNull();

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    await user.click(await screen.findByRole("menuitem", { name: "pin session Fix the transport race" }));

    const band = screen.getByLabelText("pinned sessions");
    expect(within(band).getByLabelText(/open session Fix the transport race/)).toBeDefined();
    // Still under `cadre`, where it was. Two rows, one of them the band's.
    expect(screen.getAllByLabelText(/open session Fix the transport race/)).toHaveLength(2);
    // And the band is headed rather than left as an unexplained pair of rows. `Sessions` plus a pin
    // glyph, not "Pinned sessions": the region's accessible name above carries the qualifier in
    // words, so the heading is `aria-hidden` and says it in a picture instead.
    expect(within(band).getByText("Sessions").getAttribute("aria-hidden")).toBe("true");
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
    await waitFor(() => expect(document.activeElement).toBe(rename));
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
  /**
   * Pin and Archive are **on the row**, one click each, and neither opens the session under them.
   *
   * The second half is a *structural* guard, and is honest about being one: the actions are siblings
   * of the row's button rather than children of it, so today no click can reach both and this
   * assertion cannot fail. It is kept because that is a property of the markup somebody could
   * plausibly change -- nesting the controls inside the row button is the obvious way to write this
   * -- and the failure it would cause is silent: every pin would also open the conversation.
   *
   * Verified by falsification the other way round: adding a `stopPropagation` guard changes nothing
   * here, which is what says the guard would be dead code rather than what makes this pass.
   */
  it("pins and archives from the row itself, without opening the session", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      // Two conversations, because pinning one *duplicates its row* -- the band's copy and the
      // group's -- and a single fixture would make the second click ambiguous rather than wrong.
      sessions: [
        session("s-rest", { projectId: "p-1", name: "Fix the transport race", state: "dead" as const }),
        session("s-other", { projectId: "p-1", name: "Trim the archive manifest", state: "dead" as const }),
      ],
    });
    store.getState().setActiveMachineId("m-1");
    const { controller, onOpenSession } = renderSidebar(store);

    // `button`, not `menuitem`: the row's own copy, reached without opening anything.
    await user.click(screen.getByRole("button", { name: "pin session Fix the transport race" }));
    expect(Object.values(store.getState().pinnedSessions)).toEqual([true]);
    expect(onOpenSession).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "archive session Trim the archive manifest" }));
    expect(controller.setSessionDone).toHaveBeenCalledWith("s-other", true);
    expect(onOpenSession).not.toHaveBeenCalled();
  });

  /**
   * The row's Archive makes the same prediction the menu's does, from the same `setDoneReason`.
   *
   * Two surfaces offering one verb is two chances to disagree about whether it will act, which is
   * the whole reason that prediction is a shared function rather than a condition written twice.
   */
  it("refuses the row's Archive on a running agent, reachably and with the reason", async () => {
    const store = createSessionStore();
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    store.getState().applyEvent({ type: "project.list.result", projects: [cadreProject] });
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-busy", { projectId: "p-1", name: "Fix the transport race", state: "alive" as const })],
    });
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    const archive = screen.getByRole("button", { name: "archive session Fix the transport race" });
    // `aria-disabled`, never `disabled`: the reason has to stay reachable by the reader who cannot
    // see the greyed ink, and a disabled button leaves the focus order entirely.
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    expect(archive.hasAttribute("disabled")).toBe(false);
    expect(document.getElementById(archive.getAttribute("aria-describedby") ?? "")?.textContent).toContain("still running");
    expect(tooltipOf(archive)).toContain("still running");
  });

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
    store.getState().setActiveMachineId("m-1");
    const { controller } = renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    const archive = await screen.findByRole("menuitem", { name: "archive session Fix the transport race" });
    expect(archive.textContent).toBe("Archive");
    await user.click(archive);
    expect(controller.setSessionDone).toHaveBeenCalledWith("s-rest", true);

    /*
      **The way back is not here any more**, and that is the point of the second fixture.

      This used to open the filed session's own menu and press Unarchive. An archived conversation
      is not in this list at all now -- which is what filing one is for -- so the menu that carried
      the way back has no row to hang on. `ArchivedPage` is where it went, and
      `ArchivedPage.test.tsx` is where that half of this case now lives.
    */
    expect(screen.queryByLabelText("more actions for Bump the bundle budget")).toBeNull();
    expect(screen.getByText("1 archived")).toBeTruthy();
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
    const archive = await screen.findByRole("menuitem", { name: "archive session Fix the transport race" });
    expect(archive.getAttribute("aria-disabled")).toBe("true");
    expect(archive.getAttribute("title")).toContain("still running");

    /*
      Dead, but **reachable** - and refusing to both input devices.

      Radix's own `disabled` would drop the item out of the menu's roving focus *and* give it
      `pointer-events: none`, which leaves the sentence saying why reachable by neither arrow keys
      nor a hovering pointer. The two attribute assertions above would pass just the same, which is
      why the arrow keys are here: a menu opened by pointer starts with nothing highlighted, so three
      steps down have to arrive at this item rather than skipping over it.
    */
    await user.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
    expect(document.activeElement).toBe(archive);
    await user.keyboard("{Enter}");
    expect(controller.setSessionDone).not.toHaveBeenCalled();
    // And the menu is still up. A dead item that dismisses the menu when pressed looks exactly like
    // one that did something.
    expect(screen.getByRole("menuitem", { name: "archive session Fix the transport race" })).toBeDefined();

    await user.click(archive);
    expect(controller.setSessionDone).not.toHaveBeenCalled();
  });

  /**
   * #752: no Delete in the alpha. No `session.delete` exists, so the item could only ever refuse
   * ("isn't supported yet"), and a control that can only refuse reads as a bug. Hidden until the
   * verb exists - and asserted absent, so it does not drift back as a dead row.
   */
  it("offers no delete, since no command backs it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seed(store);
    renderSidebar(store);

    await user.click(screen.getByLabelText("more actions for Fix the transport race"));
    await screen.findByRole("menuitem", { name: "archive session Fix the transport race" });
    expect(screen.queryByLabelText("delete session Fix the transport race")).toBeNull();
    expect(screen.queryByRole("menuitem", { name: /delete/i })).toBeNull();
    expect(screen.queryByText(/isn't supported yet/)).toBeNull();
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
  const ACTIVE = "bg-row-selected";
  const HOVER = "hover:bg-row-hover";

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
    // Said, not only painted, as a session row says it.
    expect(screen.getByLabelText(/unsent/).getAttribute("aria-current")).toBe("page");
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
    expect(screen.getByLabelText(/unsent/).hasAttribute("aria-current")).toBe(false);
    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
  });

  /**
   * The marker is set the instant the editor says a draft tab became active, which is *before* the
   * panel mounts and mints the draft -- and it names a machine that is very likely not the one the
   * switcher is pointed at, since the list draws exactly one. Neither case may put every light out:
   * "nothing is selected" is a statement, and it would be a false one.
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
    store.getState().setDraft("m-elsewhere", { text: "on a machine the sidebar is not pointed at" });
    store.getState().setActiveDraft("m-elsewhere");
    renderSidebar(store);

    expect(screen.queryByLabelText(/on a machine the sidebar is not pointed at/)).toBeNull();
    expect(washOf(/open session Fix the transport race/)).toContain(ACTIVE);
  });
});

/**
 * The horizon, from the switcher's menu down into the rows underneath it.
 *
 * The hook, the persistence and the filter are covered where they live
 * (`useMachineSessionView.test.tsx`, `session-list.test.ts`); what is only true here is the wiring
 * -- that the control reaches the list two components away, and that a machine emptied by its selected
 * horizon says so instead of looking like a machine with nothing on it.
 *
 * The control moved with the scope: the horizon is per machine, and the machine row it was
 * right-clicked on no longer exists, so it now sits in the switcher's menu beside `Group by` and
 * `Sort by`. The claim under test is unchanged.
 */
describe("chat list horizon", () => {
  const OLD = new Date(Date.now() - 25 * 24 * 60 * 60 * 1000).toISOString();

  function seedAges(store: ReturnType<typeof createSessionStore>, sessions: SessionSummary[]): void {
    store.getState().setMachines([
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ]);
    // An install that upgraded after all of these were written (#944), so every folder is kept: the
    // horizon is what these cases are about, and the sessions are in folders nobody registered.
    store.setState({ localKeptBefore: "9999-12-31T00:00:00.000Z" });
    store.getState().applyEvent({ type: "session.list.result", sessions });
  }

  /*
    Open the switcher, pick a span. The spans are `menuitemradio`s - in the menu's own keyboard order -
    whose selection is prevented from dismissing it, so `Group by`, `Sort by` and `Show` sit together
    and a reader adjusting two of them does not have to reopen the menu in between.

    Which is also why the Escape is not optional. Radix marks the rest of the document `aria-hidden`
    while a menu is open, so without this every `getByLabelText` below looks into a hidden subtree
    and fails for a reason that has nothing to do with the horizon.
  */
  async function chooseHorizon(
    store: ReturnType<typeof createSessionStore>,
    user: ReturnType<typeof userEvent.setup>,
    option: string,
    expected: string,
  ): Promise<void> {
    await user.click(screen.getByLabelText("Switch machine"));
    await user.click(await screen.findByRole("menuitemradio", { name: option }));
    // Guard: the pick landed. Without it a menu that swallowed the click would leave the cases below
    // asserting the default horizon and calling it a pass.
    expect(store.getState().machineSessionViews["m-1"]?.window ?? DEFAULT_MACHINE_SESSION_VIEW.window).toBe(expected);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  }

  it("shows older sessions by default, and allows narrowing to a week", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedAges(store, [
      session("s-fresh", { name: "Fix the transport race" }),
      session("s-stale", { name: "Bump the bundle budget", startedAt: OLD, modifiedAt: OLD }),
    ]);
    renderSidebar(store);

    expect(screen.getByLabelText(/open session Fix the transport race/)).toBeDefined();
    expect(screen.getByLabelText(/open session Bump the bundle budget/)).toBeDefined();

    await chooseHorizon(store, user, "Last 7 days", "7d");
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
   * sessions at all -- and nothing else on screen contradicts that, now less than ever: the count
   * that used to sit beside a machine heading went away with the heading, and the group headings
   * that replaced it are drawn from the sessions the horizon just hid.
   */
  it("says why an emptied machine is empty, and widens in one click", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    seedAges(store, [session("s-stale", { name: "Bump the bundle budget", startedAt: OLD, modifiedAt: OLD })]);
    store.getState().setMachineSessionView("m-1", { ...DEFAULT_MACHINE_SESSION_VIEW, window: "7d" });
    renderSidebar(store);

    const why = screen.getByText("No sessions in the last 7 days");
    // The explanation is the point of the line, so it wraps beside its action rather than being
    // cut to an ellipsis in a narrow sidebar.
    expect(why.className).not.toContain("truncate");
    expect(why.parentElement!.className).toContain("flex-wrap");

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

/**
 * The whole working directory distinguishes checkouts of the same repository.
 */
describe("the session card", () => {
  it("shows the session's whole working directory", async () => {
    const store = createSessionStore();
    seed(store);
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [session("s-1", { projectId: "p-1", name: "Fix the transport race", cwd: "C:/work/cadre-sidebar" })],
    });
    renderSidebar(store);

    const row = screen.getByRole("button", { name: /open session Fix the transport race/ });
    act(() => { row.focus(); });
    const card = await screen.findByLabelText("details for Fix the transport race", {}, { timeout: 3000 });
    expect(card.textContent).toContain("C:/work/cadre-sidebar");
  });
});
