import { emptyConfigStore } from "../store/configStore.js";
import { getMachineSettingsDialog, resetMachineSettingsDialog } from "./machine/machineSettingsDialogStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import { getWorkspaceDialog, resetWorkspacePage } from "./workspacePages/route.js";
import type { Platform } from "../platform/types.js";
import { MachineSwitcher } from "./MachineSwitcher.js";
import { WorkspaceNav } from "./WorkspaceNav.js";
import { ChatList } from "./ChatList.js";
import { WorkspacePageHost } from "./workspacePages/WorkspacePageHost.js";
import { WorkspaceDialogHost } from "./workspacePages/WorkspaceDialogHost.js";
import { ProjectHealthAction } from "./ProjectActions.js";
import { useChatListModel } from "./use-chat-list.js";

/**
 * Every action the retired Projects pane owned, in its new home.
 *
 * These are the tests that stop the retirement from being a quiet capability
 * loss. Merge and discard are not here - they moved to the worktree root's
 * Explorer context menu, which is a VS Code service and is gated in
 * `e2e/workbench.spec.ts`.
 */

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

const RELAY_URL = "http://relay.test";
/** What `deriveServerId` produces for this server: contexts are keyed by it, not by the relay. */
const SERVER_ID = `${RELAY_URL}#u-1`;

const RELAY_USER = {
  serverId: SERVER_ID,
  relayUrl: RELAY_URL,
  userId: "u-1",
  publicKey: "G7af/fGQIF/psdf3c1g5cCs1SE4C34M0BRRdm3hD8i4=",
  secretKey: "pRHfIGzbQgD//cScUO6v1LQnbO089qrZIQJtgwNrnxkbtp/98ZAgX+mx1/dzWDlwKzVITgLfgzQFFF2beEPyLg==",
  displayName: "Tester",
  relayOnly: true,
};

function project(over: Partial<ProjectInfo> = {}): ProjectInfo {
  return {
    projectId: "p-1",
    machineId: "m-1",
    name: "cadre",
    path: "C:/work/cadre",
    vcs: {
      kind: "git",
      refKind: "branch",
      capabilities: { isolation: "worktree", branches: true, aheadBehind: true, merge: true, fileStatus: true, stage: true, needsConnection: false },
    },
    defaultRef: "main",
    health: "ok",
    ...over,
  };
}

function stubController(): Controller {
  return { reconnectProject: vi.fn(), spawnTo: vi.fn() } as unknown as Controller;
}

function machines(store: ReturnType<typeof createSessionStore>, contextId?: string): void {
  store.getState().setMachines(
    [
      { machineId: "m-1", name: "Studio", online: true, capabilities: ["claude"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
      { machineId: "m-2", name: "Laptop", online: true, capabilities: ["codex"], lastSeenAt: "2026-06-15T09:00:00.000Z" },
    ],
    contextId,
  );
}

/**
 * The switcher above the list and the list below it, in one tree.
 *
 * They are separate components in separate parts of the window -- the switcher is in the sidebar
 * column, the list is portaled into the workbench's sidebar part -- but they read the same scope,
 * and a click on one is meant to show up in the other. Rendering only half of the pair would leave
 * the `+` with nothing to prove and the draft row with nothing to create it; it would also leave the
 * project headings, which are where every project-scoped action lives since the 2026-09-12
 * inversion, off screen entirely.
 */
function renderSidebar(store = createSessionStore(), controller = stubController()) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <MachineSwitcher />
        <WorkspaceNav />
        <ChatList onOpenSession={vi.fn()} />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller };
}

/** The switcher on its own, for the workspace-level items that never belonged to a project. */
function renderMachineSwitcher(store = createSessionStore(), controller = stubController()) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <MachineSwitcher />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller };
}

/**
 * Put a machine in scope the way a reader would: through the switcher.
 *
 * The sidebar shows one machine at a time, so a second machine is reached by switching rather than
 * by scrolling to its heading, and the `+` that follows always belongs to whatever is in scope.
 */
async function selectMachine(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
  await user.click(screen.getByLabelText("Switch machine"));
  await user.click(await screen.findByLabelText(`show ${name}`));
}

/**
 * Open a project heading's `⋯`, which is where `ProjectActions` renders now.
 *
 * It used to render inside `ProjectSwitcher`'s dropdown, under whichever project that control had
 * selected. There is no such control and no such selection since 2026-09-12: the project is a
 * heading in the list, and the actions hang off the heading that names the project they act on.
 */
async function openProjectMenu(user: ReturnType<typeof userEvent.setup>, name: string): Promise<void> {
  await user.click(screen.getByLabelText(`actions for ${name}`));
  await screen.findByRole("menu");
}

/** A relay context whose tree names one project checked out on two machines. */
function orgTree(): OrgTree {
  return {
    workspaces: [
      {
        workspaceId: "ws-1",
        name: "Core",
        role: "owner",
        createdAt: "2026-06-25T00:00:00.000Z",
        projects: [
          {
            projectId: "org-1",
            workspaceId: "ws-1",
            name: "cadre",
            createdAt: "2026-06-25T00:00:00.000Z",
            checkouts: [
              { checkoutId: "co-1", projectId: "org-1", machineId: "m-1", path: "C:/work/cadre", daemonProjectId: "p-1", createdAt: "2026-06-25T00:00:00.000Z" },
              { checkoutId: "co-2", projectId: "org-1", machineId: "m-2", path: "D:/work/cadre", daemonProjectId: "p-2", createdAt: "2026-06-25T00:00:00.000Z" },
            ],
          },
        ],
      },
    ],
  };
}

function relayStore(): ReturnType<typeof createSessionStore> {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  machines(store, SERVER_ID);
  store.getState().setOrgTree(orgTree(), SERVER_ID);
  store.getState().applyEvent({
    type: "project.list.result",
    projects: [project(), project({ projectId: "p-2", machineId: "m-2", path: "D:/work/cadre" })],
  });
  return store;
}

beforeEach(() => localStorage.clear());

/**
 * Starting a chat, which opens a **draft** rather than the spawn dialog it used to open.
 *
 * These render the switcher, the nav *and* the list, which is what the question now spans: a project
 * is a name, something has to say where a session should run, and since the 2026-09-12 inversion the
 * thing that says it is the machine switcher at the top of the sidebar. The nav's **New chat** row
 * starts a chat on whatever box that names -- it replaced the `+` that sat beside the switcher --
 * while the draft row it creates is drawn down in the list. One control, still naming its machine
 * out loud (its accessible name is "new chat on <machine>"); the machine is chosen once, above.
 *
 * A project heading carries a `+` of its own, which is a different button answering a different
 * question ("a chat *here*"): it is labelled with a project rather than a machine, so the two cannot
 * collide in a query. `SessionGroup` owns it.
 *
 * The `+` on the CHATS heading is gone with the four-rule inference behind it, and `New chat here`
 * is gone from the machine menu, because a second control with the same accessible name one glyph
 * away is a thing to disambiguate rather than to offer twice (design 2026-08-28). The tab itself is
 * the workbench's, and `e2e/interactions.spec.ts` is where a real one is opened.
 */
describe("new chat", () => {
  /** The nav's New chat row, named after the machine in scope -- no menu to open on the way. */
  async function newChatOn(user: ReturnType<typeof userEvent.setup>, machine: string): Promise<void> {
    await user.click(screen.getByLabelText(`new chat on ${machine}`));
  }

  it("creates the machine's draft and a row for it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    // Named rather than left to the fallback: `resolveActiveMachine` takes the first online machine
    // by name, which is `Laptop`, and this case is about `Studio`'s draft in particular.
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSidebar(store);
    expect(store.getState().drafts["m-1"]).toBeUndefined();

    await newChatOn(user, "Studio");

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
    expect(screen.getByLabelText("open the new chat on Studio, New chat")).toBeDefined();
  });

  /**
   * "Create **or focus**" (D5), which is the property that makes this safe to invoke twice.
   *
   * A second click that reset the draft would discard whatever somebody had already typed into it,
   * and the row above is the only thing on screen that would have said so.
   */
  it("focuses the existing draft rather than replacing it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    store.getState().setDraft("m-1", { text: "half a thought", vendor: "claude" });
    renderSidebar(store);

    await newChatOn(user, "Studio");

    expect(store.getState().drafts["m-1"]).toMatchObject({ text: "half a thought", vendor: "claude" });
  });

  /**
   * One draft per machine, so two machines are two drafts.
   *
   * Reached by *switching*, which is the part the inversion changed: both machines used to have a
   * row and a `+` on screen at once, and now the one `+` means whichever machine is in scope. What
   * the case still fences is that the second click aims at the machine the switcher was moved to
   * rather than at the first one -- a `+` that kept its original target would leave one draft here,
   * not two.
   */
  it("gives each machine in the workspace its own way in", async () => {
    const user = userEvent.setup();
    const { store } = renderSidebar(relayStore());

    await selectMachine(user, "Studio");
    await newChatOn(user, "Studio");
    await selectMachine(user, "Laptop");
    await newChatOn(user, "Laptop");

    expect(Object.keys(store.getState().drafts).sort()).toEqual(["m-1", "m-2"]);
  });

  /**
   * A `machineId` only a session names is still offered as somewhere to look -- it is the only way
   * its session is reachable at all -- and it has no capabilities to advertise and no owner to ask,
   * so a draft aimed there could offer nothing in its strip and explain nothing. Refused rather than
   * absent: a control that is simply dead is indistinguishable from a bug.
   *
   * It is a **switcher entry** now rather than a row in a roster, which is why the case has to put
   * it in scope before there is a `+` to refuse. Nothing else about the refusal moved with it.
   *
   * The machine is named by its **id**, which is what the refusal has to say out loud: "m-gone is not
   * in this workspace's machine list" tells you which box was meant, and the placeholder it replaced
   * ("Unknown machine is not in…") was a sentence with a hole where its subject should be.
   *
   * `aria-disabled` rather than the native `disabled` this button once used: a disabled button leaves
   * the focus order, which would make the sentence above the one thing on screen nobody could reach.
   */
  it("refuses a new chat on a machine only a session names", async () => {
    const user = userEvent.setup();
    const store = relayStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-ghost", machineId: "m-gone", vendor: "claude", cwd: "C:/work/cadre", name: "",
        status: "running", startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive" as const,
      }],
    });
    renderSidebar(store);
    await selectMachine(user, "m-gone");

    const ghost = screen.getByLabelText("new chat on m-gone");
    expect((ghost as HTMLButtonElement).disabled).toBe(false);
    expect(ghost.getAttribute("aria-disabled")).toBe("true");
    // The reason, reachable rather than hovered: it is what `aria-describedby` points at.
    const describedBy = ghost.getAttribute("aria-describedby");
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "m-gone is not in this workspace's machine list",
    );

    // `aria-disabled` stops nothing on its own, so the click has to be guarded too.
    await user.click(ghost);
    expect(store.getState().drafts["m-gone"]).toBeUndefined();
  });

  /**
   * The gate the dialog needed and this does not.
   *
   * `SpawnFlow` was refused on a machine with nothing registered, because a path was the one thing it
   * could not obtain. The strip's `Add folder…` obtains it, so a machine whose only session sits in an
   * unregistered directory is now a machine you can start a chat on - and the strip is where the
   * missing folder is reported.
   */
  it("allows a new chat on a machine with nothing registered", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "D:/scratch/api", name: "",
        status: "running", startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive" as const,
      }],
    });
    renderSidebar(store);

    await newChatOn(user, "Studio");

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
  });

});

/**
 * Reaching a machine's permissions from the project that is checked out on it.
 *
 * The items are `ProjectActions`' own and have not changed; what changed is the menu they hang off.
 * They were in `ProjectSwitcher`'s dropdown, which no longer exists -- so the cases open the project
 * heading's `⋯` instead, which is the only place in the running app that renders them.
 *
 * The machine is put in scope explicitly rather than left to `resolveActiveMachine`, whose fallback
 * is the first *online* machine by name (`Laptop`): the heading only appears for a project with a
 * checkout on the machine being shown, and a case that relied on the alphabet to supply one would
 * start failing the day a fixture gained a machine called `Alpha`.
 */
describe("permissions", () => {
  it("offers one permissions item per machine the project is checked out on", async () => {
    const user = userEvent.setup();
    const store = relayStore();
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    await openProjectMenu(user, "cadre");

    // Both machines, from one heading: the items are keyed on the *project's* checkouts, not on the
    // machine in scope, so a project spanning two boxes still offers the permissions of both.
    expect(screen.getByLabelText("permissions for Studio")).toBeDefined();
    expect(screen.getByLabelText("permissions for Laptop")).toBeDefined();
  });

  /*
    Selecting an item unmounts the menu content, so a dialog -- or the state that decided to show one
    -- owned inside the menu was destroyed in the same tick and the action silently did nothing. That
    used to be answered by putting the state on the switcher, a sibling that outlives the menu.

    Machine settings is a workspace page now, so the answer is stronger: the request is a
    module-level route that no React tree owns, and the item writes it directly. Asserted on the
    route rather than on a rendered dialog, because nothing in *this* tree renders the page --
    `WorkspacePageHost` does, one level up in `AppShell`, and standing it up here would be testing
    the page from the sidebar's suite.

    The machine chosen is `Laptop`, which is deliberately **not** the one in scope: an item that
    ignored its own machine and opened whichever one the sidebar happened to be showing is the defect
    this names.
  */
  it("asks for machine settings for the machine chosen, after the menu closes", async () => {
    const user = userEvent.setup();
    resetWorkspacePage();
    resetMachineSettingsDialog();
    const store = relayStore();
    store.getState().setActiveMachineId("m-1");
    renderSidebar(store);

    await openProjectMenu(user, "cadre");
    await user.click(screen.getByLabelText("permissions for Laptop"));

    expect(screen.queryByLabelText("permissions for Laptop")).toBeNull();
    expect(getMachineSettingsDialog()).toMatchObject({
      machineName: "Laptop",
      section: "permissions",
    });
  });

  // §4.2.2: permissions are a relay concept. In a local context there is no server and no
  // registry, so the affordance is absent rather than failing on click.
  it("is absent in a local context", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSidebar(store);

    await openProjectMenu(user, "cadre");

    // The menu is open -- its other items are there -- and holds no permissions item at all.
    expect(screen.getByLabelText("actions for cadre").hasAttribute("data-popup-open")).toBe(true);
    expect(screen.queryByLabelText(/^permissions for/)).toBeNull();
  });
});

/**
 * **The health fix: on the project card, and on the heading's `⋯` menu.**
 *
 * It hung under `ProjectSwitcher`'s trigger until the 2026-09-12 inversion retired that control, and
 * for a while nothing re-homed it. The project card took it first (`SessionGroup` renders
 * `ProjectHealthAction` there), but the card was reached by keyboard only through a click on the
 * heading - and that click folds the project now. So the menu carries it too, as `ProjectActions`
 * items, and the last case below goes through the menu a keyboard reader actually has.
 *
 * The first cases are mounted **directly on the component** the card renders, which is what they
 * prove: the prompt's own behaviour - its label, its Sign in variant, its silence when healthy.
 *
 * The other half of the original first case -- the `offline` badge inside `select project cadre` --
 * is gone rather than moved. It asserted on a row of `ProjectSwitcher`'s *project list*, and there
 * is no project list: a project is a heading now, chosen by the tab in front of you rather than
 * picked out of a dropdown.
 */
function HealthProbe() {
  const { entries } = useChatListModel();
  const entry = entries[0];
  return entry ? <ProjectHealthAction entry={entry} /> : null;
}

function renderHealth(store = createSessionStore(), controller = stubController()) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <HealthProbe />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller };
}

describe("health", () => {
  it("offers a reconnect for an unreachable checkout", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unreachable" })] });
    const { controller } = renderHealth(store);

    await user.click(screen.getByLabelText("reconnect cadre"));

    expect(controller.reconnectProject).toHaveBeenCalledWith("p-1");
  });

  it("says Sign in rather than Reconnect when the VCS wants credentials", () => {
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unauthenticated" })] });
    renderHealth(store);

    // Named for what it says: "Sign in" on the button, "sign in to cadre" to a screen reader - not
    // the reconnect name over a sign-in label, which reads as a different action.
    expect(screen.getByLabelText("sign in to cadre").textContent).toContain("Sign in");
    expect(screen.queryByLabelText("reconnect cadre")).toBeNull();
  });

  it("offers nothing when every checkout is healthy", () => {
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderHealth(store);

    expect(screen.queryByLabelText("reconnect cadre")).toBeNull();
  });

  /*
    The re-home the previous fence ("reachable from nowhere in the sidebar") was waiting for: the
    heading's `⋯` menu offers the reconnect, and choosing it reaches the controller. Through the menu
    because that is the keyboard's route now - the card no longer takes focus on a click.
  */
  it("is offered on the project heading's menu, and reconnects from there", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unreachable" })] });
    const controller = stubController();
    renderSidebar(store, controller);

    await screen.findByLabelText("actions for cadre");
    await openProjectMenu(user, "cadre");
    await user.click(screen.getByRole("menuitem", { name: "reconnect cadre" }));

    expect(controller.reconnectProject).toHaveBeenCalledWith("p-1");
  });

  /*
    And from the keyboard alone, which is the whole reason it is on the menu: the card no longer
    takes focus, so a reader without a pointer reaches the fix by opening the `...` with Enter and
    walking to it with the arrows. No click anywhere in this case.
  */
  it("is reachable from the keyboard alone, through the heading's menu", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().setActiveMachineId("m-1");
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unauthenticated" })] });
    const controller = stubController();
    renderSidebar(store, controller);

    const trigger = await screen.findByLabelText("actions for cadre");
    act(() => trigger.focus());
    await user.keyboard("{Enter}");
    const item = await screen.findByRole("menuitem", { name: "sign in to cadre" });
    for (let step = 0; step < 12 && document.activeElement !== item; step += 1) await user.keyboard("{ArrowDown}");
    expect(document.activeElement).toBe(item);
    await user.keyboard("{Enter}");

    expect(controller.reconnectProject).toHaveBeenCalledWith("p-1");
  });
});

/**
 * The workspace-level items, which went the *other* way from the project-level ones.
 *
 * `New workspace…` is not about a project -- it creates the thing projects live in -- so retiring
 * `ProjectSwitcher` sent it up to `MachineSwitcher` rather than down onto a project heading that may
 * not exist yet. `Add project…` went there too at first, and has since left for the `+` in the
 * PROJECTS header (`ChatList.add-project.test.tsx`), so the menu must no longer carry it.
 */
describe("org creation", () => {
  it("offers new workspace in a writable relay workspace", async () => {
    const user = userEvent.setup();
    renderMachineSwitcher(relayStore());

    await user.click(screen.getByLabelText("Switch machine"));

    expect(await screen.findByLabelText("new workspace")).toBeDefined();
  });

  /**
   * "Add checkout…" used to sit beside it, and made the same two writes the spawn dialog makes: a
   * daemon project and a checkout record. A path is chosen per session now, so registering one on its
   * own is a checkout nobody asked for - and that dialog never asked whose machine it was writing to,
   * which is the gate the spawn flow applies. Removed rather than left as a second route.
   */
  it("no longer offers a way to add a checkout on its own", async () => {
    const user = userEvent.setup();
    renderMachineSwitcher(relayStore());

    await user.click(screen.getByLabelText("Switch machine"));

    expect(screen.queryByLabelText("add checkout")).toBeNull();
    expect(screen.queryByText(/Add checkout/)).toBeNull();
  });

  it("offers no workspace creation in a local context, where there is no workspace to create one in", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderMachineSwitcher(store);

    await user.click(screen.getByLabelText("Switch machine"));

    expect(screen.queryByLabelText("new workspace")).toBeNull();
    // Nor "Add project": its one home is the `+` in the PROJECTS header now.
    expect(screen.queryByLabelText("add project")).toBeNull();
  });

  it("opens the new-workspace dialog", async () => {
    const user = userEvent.setup();
    renderMachineSwitcher(relayStore());

    await user.click(screen.getByLabelText("Switch machine"));
    await user.click(await screen.findByLabelText("new workspace"));

    expect(screen.getByLabelText("workspace name")).toBeDefined();
  });

  /**
   * The user who needs "New workspace" most is the one with no writable workspace to hang it off.
   * Gating it on `useAddProjectTarget`'s writable-workspace verdict - which "Add project" does need -
   * made the *first* workspace impossible to create from the GUI, and the switcher itself unopenable.
   *
   * The trigger is checked for `disabled` here as it was on the old switcher, and for the same
   * reason: this store has no machines *and* no workspaces, which is the state a control is most
   * tempted to close over -- and closing over it would hide the one item that gets the reader out.
   */
  it("still offers new workspace to a relay user with no writable workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID });
    store.getState().setOrgTree({ workspaces: [] }, SERVER_ID);
    renderMachineSwitcher(store);

    const trigger = screen.getByLabelText("Switch machine");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await user.click(trigger);

    expect(await screen.findByLabelText("new workspace")).toBeDefined();
    // "Add project" is not in this menu at all any more (and genuinely needs a workspace).
    expect(screen.queryByLabelText("add project")).toBeNull();
  });
});

/**
 * `Project settings…`, which went down onto the heading rather than up into the machine menu.
 *
 * It is a project-scoped action, and the project is a heading now -- so the item is `Edit project`
 * on that heading's `⋯`, reading the same entry the heading was built from. The switcher's version
 * had to guess nothing because a control had *selected* a project; this one has to guess nothing
 * because the reader pointed at one.
 */
describe("project settings", () => {
  beforeEach(() => resetWorkspacePage());

  /** The sidebar and the editor area's page host beside it, as `AppShell` lays them out. */
  function renderSidebarWithPages(store: ReturnType<typeof createSessionStore>, controller = stubController()) {
    render(
      <PlatformProvider value={webPlatform}>
        <AppProvider value={{ store, controller }}>
          <MachineSwitcher />
          <WorkspaceNav />
          <ChatList onOpenSession={vi.fn()} />
          <WorkspacePageHost />
          <WorkspaceDialogHost />
        </AppProvider>
      </PlatformProvider>,
    );
  }

  it("opens the edit-project panel from the heading's own menu, seeded with its name", async () => {
    const user = userEvent.setup();
    const store = relayStore();
    store.getState().setActiveMachineId("m-1");
    renderSidebarWithPages(store);

    await openProjectMenu(user, "cadre");
    await user.click(screen.getByRole("menuitem", { name: "Edit project" }));

    expect(await screen.findByRole("dialog", { name: "Edit cadre" })).toBeDefined();
    expect(getWorkspaceDialog()).toMatchObject({ page: "project", entryKey: "org:org-1" });
    const nav = await screen.findByLabelText("project settings sections");
    expect(nav.textContent).toContain("cadre");
    expect((screen.getByLabelText("project name") as HTMLInputElement).value).toBe("cadre");
  });

  /*
    The rename, end to end through the model the whole window reads.

    Mounting the modal alone cannot prove this. `renameOrgProject` refetches the org tree and nothing
    else -- there is no local patch anywhere -- so "the new name appears" is a claim about the
    sidebar re-deriving its tree from the store, and about every label being taken from that entry
    rather than kept beside it. The stub therefore does what the real controller does (write, then
    land a fresh tree) and the assertion is on the **heading**, which the settings page never touches.

    It used to be asserted on the switcher's own line, because the switcher named the project. It
    names the machine now, so the heading is where a rename has to land.
  */
  it("a rename reaches the project heading it was opened from", async () => {
    const user = userEvent.setup();
    const store = relayStore();
    store.getState().setActiveMachineId("m-1");
    const withName = (name: string): OrgTree => {
      const tree = orgTree();
      tree.workspaces[0]!.projects[0]!.name = name;
      return tree;
    };
    const renameOrgProject = vi.fn(async (_projectId: string, name: string) => {
      // What `refreshOrgTree` does after the relay answers, and the only thing that does.
      act(() => { store.getState().setOrgTree(withName(name), SERVER_ID); });
    });
    renderSidebarWithPages(store, { ...stubController(), renameOrgProject } as unknown as Controller);

    expect(screen.getByRole("button", { name: "cadre", expanded: true })).toBeDefined();

    await openProjectMenu(user, "cadre");
    await user.click(screen.getByRole("menuitem", { name: "Edit project" }));
    const field = await screen.findByLabelText("project name");
    await user.clear(field);
    await user.type(field, "Ledger");
    await user.click(screen.getByLabelText("rename project"));

    await waitFor(() => expect(renameOrgProject).toHaveBeenCalledWith("org-1", "Ledger"));
    // And the page that did it agrees, from the same entry rather than from what was typed.
    await waitFor(() => expect(screen.getByLabelText("project settings sections").textContent).toContain("Ledger"));
    await user.click(screen.getByRole("button", { name: "close settings" }));
    expect(await screen.findByRole("button", { name: "Ledger", expanded: true })).toBeDefined();
  });
});
