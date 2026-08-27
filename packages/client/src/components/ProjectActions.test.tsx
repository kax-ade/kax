import { emptyConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree, ProjectInfo } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { ProjectSwitcher } from "./ProjectSwitcher.js";
import { ChatList } from "./ChatList.js";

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

function renderSwitcher(store = createSessionStore(), controller = stubController()) {
  render(
    <PlatformProvider value={webPlatform}>
      <AppProvider value={{ store, controller }}>
        <ProjectSwitcher />
      </AppProvider>
    </PlatformProvider>,
  );
  return { store, controller };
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
 * These render the chat list rather than the switcher for the reason they always did: a project is a
 * name, and something further down has to say where a session should run. What changed on
 * 2026-08-28 is that there are now **two** places that say it - the `+` on the CHATS row, which
 * infers a machine, and a `New chat here` item inside each machine's `...`, which names one - so the
 * cases below cover both and the shared behaviour once. The tab itself is the workbench's, and
 * `e2e/interactions.spec.ts` is where a real one is opened.
 */
describe("new chat", () => {
  function renderChats(store = createSessionStore(), controller = stubController()) {
    render(
      <PlatformProvider value={webPlatform}>
        <AppProvider value={{ store, controller }}>
          <ChatList onOpenSession={vi.fn()} />
        </AppProvider>
      </PlatformProvider>,
    );
    return { store, controller };
  }

  /** Reach one machine's `New chat here`, which lives behind its row menu. */
  async function newChatOn(user: ReturnType<typeof userEvent.setup>, machine: string): Promise<void> {
    await user.click(screen.getByLabelText(`more actions for ${machine}`));
    await user.click(await screen.findByLabelText(`new chat on ${machine}`));
  }

  it("creates the machine's draft and a row for it", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderChats(store);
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
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    store.getState().setDraft("m-1", { text: "half a thought", vendor: "claude" });
    renderChats(store);

    await newChatOn(user, "Studio");

    expect(store.getState().drafts["m-1"]).toMatchObject({ text: "half a thought", vendor: "claude" });
  });

  /** One draft per machine, so two machines are two drafts and two rows. */
  it("gives each machine in the workspace its own way in", async () => {
    const user = userEvent.setup();
    const { store } = renderChats(relayStore());

    await newChatOn(user, "Studio");
    await newChatOn(user, "Laptop");

    expect(Object.keys(store.getState().drafts).sort()).toEqual(["m-1", "m-2"]);
  });

  /**
   * A `machineId` only a session names gets a synthetic row so the session is visible - and that row
   * has no capabilities to advertise and no owner to ask, so a draft aimed there could offer nothing
   * in its strip and explain nothing. Refused rather than absent: a control that is simply dead is
   * indistinguishable from a bug.
   *
   * The row is named by its **id**, which is what the refusal has to say out loud: "m-gone is not in
   * this workspace's machine list" tells you which box was meant, and the placeholder it replaced
   * ("Unknown machine is not in…") was a sentence with a hole where its subject should be.
   *
   * `aria-disabled` rather than `disabled` now that it is a menu item: Radix's `disabled` removes an
   * item from roving focus and kills its pointer events, which would make the sentence above the one
   * thing on screen nobody could reach.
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
    renderChats(store);

    await user.click(screen.getByLabelText("more actions for m-gone"));
    const ghost = await screen.findByLabelText("new chat on m-gone");
    expect(ghost.getAttribute("aria-disabled")).toBe("true");
    expect(ghost.getAttribute("title")).toBe("m-gone is not in this workspace's machine list");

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
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-1", machineId: "m-1", vendor: "claude", cwd: "D:/scratch/api", name: "",
        status: "running", startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive" as const,
      }],
    });
    renderChats(store);

    await newChatOn(user, "Studio");

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
  });

  /*
    The CHATS row's `+`. Its target rules are unit-tested against `newChatTarget`; what these two add
    is that the button is wired to them at all, and that the disabled case is reachable through the
    real list rather than only through the pure function.
  */
  it("starts a chat from the CHATS row on the only machine there is", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderChats(store);

    await user.click(screen.getByLabelText("new chat"));

    expect(store.getState().drafts["m-1"]).toEqual({ machineId: "m-1" });
  });

  /*
    Refused *reachably*, the same rule the machine menu's blocked item follows: a natively `disabled`
    button leaves the focus order, so the sentence explaining the refusal would be reachable only by
    hovering -- which a keyboard or screen-reader user cannot do. Raised in review, 2026-08-28.
  */
  it("refuses the CHATS row's + when no machine qualifies, reachably", async () => {
    const user = userEvent.setup();
    // No machines at all, which is the honest end of an inferred target: there is nothing to infer.
    const store = createSessionStore();
    store.getState().applyEvent({ type: "project.list.result", projects: [] });
    renderChats(store);

    const plus = screen.getByLabelText("new chat") as HTMLButtonElement;
    expect(plus.disabled).toBe(false);
    expect(plus.getAttribute("aria-disabled")).toBe("true");
    expect(plus.title).toBe("Add a machine to this project to start a chat");

    const describedBy = plus.getAttribute("aria-describedby");
    expect(describedBy).toBeTruthy();
    expect(document.getElementById(describedBy ?? "")?.textContent).toBe(
      "Add a machine to this project to start a chat",
    );

    // `aria-disabled` stops nothing on its own, so the click has to be guarded too.
    await user.click(plus);
    expect(Object.keys(store.getState().drafts)).toEqual([]);
  });
});

describe("permissions", () => {
  it("offers one permissions item per machine the project is checked out on", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.getByLabelText("permissions for Studio")).toBeDefined();
    expect(screen.getByLabelText("permissions for Laptop")).toBeDefined();
  });

  // Selecting an item unmounts the menu content, so a dialog (or the state that decides to show
  // one) owned inside the menu would be destroyed in the same tick and the action would silently
  // do nothing. The dialog is a sibling of the menu, and this is what proves it.
  it("actually opens machine settings for the machine chosen, after the menu closes", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByLabelText("permissions for Laptop"));

    expect(screen.queryByLabelText("permissions for Laptop")).toBeNull();
    expect(await screen.findByRole("dialog")).toBeDefined();
  });

  // §4.2.2: permissions are a relay concept. In a local context there is no server and no
  // registry, so the affordance is absent rather than failing on click.
  it("is absent in a local context", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSwitcher(store);

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByLabelText(/^permissions for/)).toBeNull();
  });
});

describe("health", () => {
  it("marks an unreachable project in the list and offers the reconnect beside the switcher", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unreachable" })] });
    const { controller } = renderSwitcher(store);

    const reconnect = screen.getByLabelText("reconnect cadre");
    await user.click(reconnect);
    expect(controller.reconnectProject).toHaveBeenCalledWith("p-1");

    await user.click(screen.getByLabelText("active workspace"));
    expect(within(screen.getByLabelText("select project cadre")).getByText("offline")).toBeDefined();
  });

  it("says Sign in rather than Reconnect when the VCS wants credentials", () => {
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project({ health: "unauthenticated" })] });
    renderSwitcher(store);

    expect(screen.getByLabelText("reconnect cadre").textContent).toContain("Sign in");
  });

  it("offers nothing when every checkout is healthy", () => {
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSwitcher(store);

    expect(screen.queryByLabelText("reconnect cadre")).toBeNull();
  });
});

describe("org creation", () => {
  it("offers new workspace in a writable relay workspace", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.getByLabelText("new workspace")).toBeDefined();
  });

  /**
   * "Add checkout…" used to sit beside it, and made the same two writes the spawn dialog makes: a
   * daemon project and a checkout record. A path is chosen per session now, so registering one on its
   * own is a checkout nobody asked for - and that dialog never asked whose machine it was writing to,
   * which is the gate the spawn flow applies. Removed rather than left as a second route.
   */
  it("no longer offers a way to add a checkout on its own", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByLabelText("add checkout")).toBeNull();
    expect(screen.queryByText(/Add checkout/)).toBeNull();
  });

  it("offers no workspace creation in a local context, where there is no workspace to create one in", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSwitcher(store);

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByLabelText("new workspace")).toBeNull();
    // "Add project" is the local flow and stays exactly where it was.
    expect(screen.getByLabelText("add project")).toBeDefined();
  });

  it("opens the new-workspace dialog", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByLabelText("new workspace"));

    expect(screen.getByLabelText("workspace name")).toBeDefined();
  });

  /**
   * The user who needs "New workspace" most is the one with no writable workspace to hang it off.
   * Gating it on `useAddProjectTarget`'s writable-workspace verdict - which "Add project" does need -
   * made the *first* workspace impossible to create from the GUI, and the switcher itself unopenable.
   */
  it("still offers new workspace to a relay user with no writable workspace", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    store.getState().addServer(RELAY_USER);
    store.getState().ensureContextForServer(RELAY_USER);
    store.getState().setActiveScope({ contextId: SERVER_ID });
    store.getState().setOrgTree({ workspaces: [] }, SERVER_ID);
    renderSwitcher(store);

    const trigger = screen.getByLabelText("active workspace");
    expect(trigger.hasAttribute("disabled")).toBe(false);
    await user.click(trigger);

    expect(screen.getByLabelText("new workspace")).toBeDefined();
    // "Add project" genuinely needs a workspace, so it stays absent.
    expect(screen.queryByLabelText("add project")).toBeNull();
  });
});
