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

describe("spawn", () => {
  /**
   * The `+` is per machine now, so these render the chat list rather than the switcher: a project is
   * a name, and the machine row is the first place on screen that can say where a session should run.
   */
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

  it("opens the spawn flow for the machine whose + was clicked", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderChats(store);

    await user.click(screen.getByLabelText("new session on Studio"));

    expect(screen.getByText("Spawn in cadre")).toBeDefined();
  });

  // One org project on two machines: the pane drew a `+` per checkout and the switcher had to ask
  // which one. Neither is needed now - the row the reader clicked *is* the answer.
  it("gives each machine the project can run on its own +", () => {
    renderChats(relayStore());

    expect(screen.getByLabelText("new session on Studio")).toBeDefined();
    expect(screen.getByLabelText("new session on Laptop")).toBeDefined();
  });

  /**
   * The mistake the old single button could make: spawning on whichever checkout sorted first is only
   * noticed after the agent has written files. The machine clicked is the machine spawned on, and the
   * checkout that travels with the spawn is that machine's.
   */
  it("spawns on the machine that was clicked, with that machine's checkout", async () => {
    const user = userEvent.setup();
    const { controller } = renderChats(relayStore());

    await user.click(screen.getByLabelText("new session on Laptop"));
    // Laptop enumerated codex and not claude, so the vendor has to move with the target - the dialog
    // refuses the pair, not the machine.
    await user.click(screen.getByLabelText(/vendor/i));
    await user.click(await screen.findByText("codex"));
    await user.click(screen.getByRole("button", { name: /^spawn$/i }));

    expect(controller.spawnTo).toHaveBeenCalledWith(
      { kind: "worktree.new", projectId: "p-2", base: "main" },
      "codex",
      { checkoutId: "co-2", orgProjectId: "org-1" },
      "m-2",
    );
  });

  /**
   * A relay project can be checked out somewhere new, but only on a machine that exists as far as the
   * relay is concerned. A `machineId` only a session names gets a synthetic "Unknown machine" row so
   * the session is visible - and that row has no capabilities, no owner to ask and no route to
   * register a directory, so the `+` on it is refused rather than aiming a spawn at an id nothing can
   * confirm.
   */
  it("refuses the + on a machine only a session names", () => {
    const store = relayStore();
    store.getState().applyEvent({
      type: "session.list.result",
      sessions: [{
        sessionId: "s-ghost", machineId: "m-gone", vendor: "claude", cwd: "C:/work/cadre", name: "",
        status: "running", startedAt: "2026-06-15T09:00:00.000Z", lastSeq: -1, state: "alive" as const,
      }],
    });
    renderChats(store);

    // The real machines still offer it; this one says why it cannot.
    expect((screen.getByLabelText("new session on Studio") as HTMLButtonElement).disabled).toBe(false);
    const ghost = screen.getByLabelText("new session on Unknown machine") as HTMLButtonElement;
    expect(ghost.disabled).toBe(true);
    expect(ghost.title).toBe("cadre is not registered on Unknown machine");
  });

  it("is disabled, and says why, for a directory nobody registered", () => {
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

    const button = screen.getByLabelText("new session on Studio");
    expect(button.hasAttribute("disabled")).toBe(true);
    // Offered, refused and explained: a control that is simply dead is indistinguishable from a bug.
    expect(button.getAttribute("title")).toBe("api is not registered on Studio");
  });
});

describe("share", () => {
  it("offers one share item per machine the project is checked out on", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.getByLabelText("share Studio")).toBeDefined();
    expect(screen.getByLabelText("share Laptop")).toBeDefined();
  });

  // Selecting an item unmounts the menu content, so a dialog (or the state that decides to show
  // one) owned inside the menu would be destroyed in the same tick and the action would silently
  // do nothing. The dialog is a sibling of the menu, and this is what proves it.
  it("actually opens the share dialog for the machine chosen, after the menu closes", async () => {
    const user = userEvent.setup();
    renderSwitcher(relayStore());

    await user.click(screen.getByLabelText("active workspace"));
    await user.click(screen.getByLabelText("share Laptop"));

    expect(screen.queryByLabelText("share Laptop")).toBeNull();
    expect(await screen.findByRole("dialog")).toBeDefined();
  });

  // §4.2.2: sharing is a relay operation. In a local context there is no server and no registry,
  // so the affordance is absent rather than failing on click.
  it("is absent in a local context", async () => {
    const user = userEvent.setup();
    const store = createSessionStore();
    machines(store);
    store.getState().applyEvent({ type: "project.list.result", projects: [project()] });
    renderSwitcher(store);

    await user.click(screen.getByLabelText("active workspace"));

    expect(screen.queryByLabelText(/^share/)).toBeNull();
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
