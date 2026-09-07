import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
import { createLocalConfigStore } from "../store/configStore.js";
import { emptyCredentialStore } from "../store/credentials.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { LocalDaemonContext } from "../daemon/context.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus, MachineAdded } from "../platform/localDaemon.js";
import { ChatList } from "./ChatList.js";

/**
 * The click the whole of #51 exists for: join a server, join a workspace, add your own box, work.
 *
 * These render the real `ChatList` rather than the button alone, because the interesting part is not
 * the button - it is that enrollment is offered without pretending the unregistered box is a machine
 * in the roster, and that one click both enrols it and opens a draft.
 */

const RELAY_URL = "http://relay.test";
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

const ADDED: MachineAdded = {
  machineId: "m-this-box",
  workspaceId: "ws-1",
  bindingId: "b-new",
  name: "dee-laptop",
  membership: { userId: "u-1", role: "member" },
  bindingWritten: true,
};

/** Tauri, because the web build has no daemon to enrol and so is never offered the row. */
const desktopPlatform: Platform = {
  kind: "tauri",
  hasLocalDaemon: true,
  localDaemon: null,
  credentials: emptyCredentialStore,
  // #350 unified settings, selection memory and themes onto one `ConfigStore`; `localStorage` is the
  // one every other component test gets, and nothing here reads it.
  config: createLocalConfigStore(),
  async getAppVersion() { return "test"; },
  themeReader() { return null; },
  async exportTheme() {},
  async openExternal() {},
};

/** Running, with no binding for this relay: the state that produces the offer. */
function unboundDaemon(): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy: "app",
      cadreVersion: "0.1.0",
      protocolVersion: "0.1.0",
      nodeVersion: "none",
      capabilities: ["claude"],
      bindings: [],
    },
  };
}

function controls(over: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    available: true,
    status: unboundDaemon(),
    paths: { nativeCli: "C:/app/cadre.exe", stateDir: "C:/Users/dev/.cadre", isDev: false },
    busy: null,
    actionError: null,
    logLines: null,
    mirror: null,
    mirrorPending: false,
    start: vi.fn(),
    stop: vi.fn(),
    restart: vi.fn(),
    refresh: vi.fn(),
    loadLogs: vi.fn(),
    revealLog: vi.fn(),
    setMirror: vi.fn(),
    addThisMachine: vi.fn(async () => ADDED),
    ...over,
  };
}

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
            checkouts: [],
          },
        ],
      },
    ],
  };
}

/**
 * A relay workspace with one project and, by default, no machines at all - the reported symptom.
 *
 * `idleLocal` dials the local daemon and leaves it empty, which is the only state that lets the restart
 * be taken silently: without it an empty session map means "never asked", not "nothing running".
 */
function relayStore(options: { machineIds?: string[]; idleLocal?: boolean } = {}) {
  const machineIds = options.machineIds ?? [];
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (options.idleLocal === true) {
    store.getState().setConnection("connected", undefined, "local");
    store.getState().applyEvent({ type: "session.list.result", sessions: [] }, "local");
  }
  store.getState().setOrgTree(orgTree(), SERVER_ID);
  store.getState().setMachines(
    machineIds.map((machineId) => ({
      machineId,
      name: machineId === "m-this-box" ? "dee-laptop" : "Studio",
      online: true,
      capabilities: ["claude"],
      lastSeenAt: "2026-06-15T09:00:00.000Z",
    })),
    SERVER_ID,
  );
  store.getState().setActiveProjectKey("org:org-1");
  return store;
}

function stubController(): Controller {
  return { connectRelayFanout: vi.fn(), spawnTo: vi.fn(), reconnectProject: vi.fn() } as unknown as Controller;
}

function renderChats(
  daemon: LocalDaemonControls = controls(),
  store = relayStore(),
  controller = stubController(),
) {
  render(
    <PlatformProvider value={desktopPlatform}>
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={daemon}>
          <ChatList onOpenSession={vi.fn()} />
        </LocalDaemonContext.Provider>
      </AppProvider>
    </PlatformProvider>,
  );
  return { daemon, store, controller };
}

beforeEach(() => localStorage.clear());

describe("the add-this-machine callout", () => {
  it("offers enrollment without adding a machine row to an empty roster", () => {
    renderChats();

    expect(screen.getByText("Work from this machine")).toBeDefined();
    expect(screen.getByLabelText("add this machine to the workspace")).toBeDefined();
    expect(screen.queryByRole("heading", { level: 3, name: "This machine" })).toBeNull();
  });

  /*
    Not "offline", which is how the original bug was reported: "my machine showed up but it's offline".
    Saying that about a pending row sends the reader off to go look at the box, when the truth is that
    nothing has added it yet and the fix is the button immediately beside it.

    It used to be said by the row's own dot -- a hollow ring labelled "not on this server yet", drawn
    deliberately unlike the filled `bg-muted-foreground` of a genuinely unreachable machine, because at
    that point the colour *was* the message. Reachability is the ONLINE/OFFLINE heading now (design
    2026-09-02), so the claim is made by position instead: the offer sits under neither, and there is no
    dot left to contradict it.

    Absence of the groups rather than document position, because with nothing else on the roster there
    is no group to be positioned after -- and that is the state this row exists for.
  */
  it("keeps the enrollment flow outside both machine categories", () => {
    renderChats();

    for (const group of ["online machines", "offline machines"]) {
      expect(screen.queryByRole("group", { name: group })).toBeNull();
    }
    expect(screen.queryByLabelText("machine offline")).toBeNull();
    expect(screen.queryByLabelText("not on this server yet")).toBeNull();
  });

  it("keeps the callout outside a populated machine roster", () => {
    renderChats(controls(), relayStore({ machineIds: ["m-other"] }));

    const callout = screen.getByRole("complementary", { name: "Work from this machine" });
    const online = screen.getByRole("group", { name: "online machines" });
    expect(online.contains(callout)).toBe(false);
    expect(screen.getByText("Studio")).toBeDefined();
    expect(screen.queryByRole("heading", { level: 3, name: "This machine" })).toBeNull();
  });

  it("offers nothing on a machine the relay already lists for this box", () => {
    const bound = controls({
      status: {
        ...unboundDaemon(),
        info: { ...unboundDaemon().info!, bindings: [{ bindingId: "b-1", relayUrl: RELAY_URL, machineId: "m-this-box", workspaceId: "ws-1" }] },
      },
    });
    renderChats(bound, relayStore({ machineIds: ["m-this-box"] }));

    expect(screen.queryAllByText("This machine")).toEqual([]);
    expect(screen.queryByLabelText("add this machine to the workspace")).toBeNull();
  });

  /*
    The whole ask, in one case: *one* click.

    It used to end in `findByRole("dialog")`, and the dialog had to be hoisted out of this row so the
    roster refresh replacing the pending row could not unmount it. A draft has neither problem: it is
    store state keyed by the id the relay just minted, so the hoisting is gone rather than moved, and
    what this asserts is the draft against that id. The tab it also opens belongs to the workbench and
    is `e2e/enrol-this-machine.spec.ts`'s to prove.
  */
  it("enrols and opens a draft chat on the new machine from a single click", async () => {
    const user = userEvent.setup();
    const { daemon, store } = renderChats(controls(), relayStore({ idleLocal: true }));

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, workspaceId: "ws-1" });
    // Nothing else. The daemon watches `bindings/` and starts the uplink itself.
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(store.getState().drafts["m-this-box"]).toEqual({ machineId: "m-this-box" });
  });

  /*
    **The rework, at the surface.** This used to be two cases: idle daemon, restart taken silently and
    the dialog opens; anything else, restart *offered* in a banner and no dialog, because the machine
    was on the relay and still offline until the daemon rebooted. `cadred` reconciles `bindings/` while
    it runs, so the state of the local daemon has stopped being part of this click - one click, one
    draft, no banner, whatever the daemon happens to be doing.
  */
  it("opens the draft and no banner however busy the local daemon is", async () => {
    const user = userEvent.setup();
    // Never dialled, which is what a restored relay context looks like and used to be the ambiguous
    // case the banner existed for.
    const { daemon, store } = renderChats();

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(store.getState().drafts["m-this-box"]).toBeDefined();
    expect(screen.queryByRole("status")).toBeNull();
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(daemon.stop).not.toHaveBeenCalled();
  });

  it("announces enrollment while it is in progress", async () => {
    const user = userEvent.setup();
    const daemon = controls({ addThisMachine: vi.fn(() => new Promise<MachineAdded>(() => {})) });
    renderChats(daemon);

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(screen.getByRole("status").textContent).toBe("Adding this machine…");
  });

  it("shows the CLI's own refusal beside the callout and leaves it clickable again", async () => {
    const user = userEvent.setup();
    const daemon = controls({
      actionError: "only an owner or admin can mint a workspace auth key",
      addThisMachine: vi.fn(async () => { throw new Error("only an owner or admin can mint a workspace auth key"); }),
    });
    renderChats(daemon);

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    const button = screen.getByLabelText("add this machine to the workspace");
    const alert = screen.getByRole("alert");
    const callout = screen.getByRole("complementary", { name: "Work from this machine" });
    expect(alert.textContent).toContain("owner or admin");
    expect(callout.contains(alert)).toBe(true);
    expect(button.getAttribute("aria-describedby")).toBe(alert.id);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Re-enabled: a button that stayed disabled after a refusal makes the retry impossible.
    expect((button as HTMLButtonElement).disabled).toBe(false);
  });
});
