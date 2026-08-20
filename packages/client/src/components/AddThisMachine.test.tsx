import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OrgTree } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { PlatformProvider } from "../platform/context.js";
import type { Platform } from "../platform/types.js";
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
 * the button - it is that the offer appears at all, and that one click both enrols and opens the spawn
 * dialog. The dialog is the half that a row-owned component could not deliver: enrolment succeeding is
 * what removes the row that started it.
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

describe("the pending This machine row", () => {
  it("offers this box where the workspace lists no machines at all", () => {
    renderChats();

    expect(screen.getAllByText("This machine").length).toBeGreaterThan(0);
    expect(screen.getByLabelText("add this machine to the workspace")).toBeDefined();
  });

  /*
    Not "offline". The dot beside a pending row would otherwise say a machine that belongs here cannot
    be reached, and the user's next move for that is to go look at the box - when the truth is that
    nothing has added it yet, and the fix is the button right beside it.
  */
  it("says the machine is not added rather than reporting it offline", () => {
    renderChats();

    expect(screen.getByLabelText("not on this server yet")).toBeDefined();
    expect(screen.queryByLabelText("machine offline")).toBeNull();
  });

  /*
    The sentence was right and the paint was not, which is how this shipped bug was reported: "my
    machine showed up but it's offline". `bg-muted-foreground` is the offline swatch, so a pending row
    drew a dot indistinguishable from an unreachable machine and only the `aria-label` disagreed.
    Asserted on the class because here the colour *is* the message - there is no other output to read.
  */
  it("paints the pending dot as a hollow ring rather than the offline swatch", () => {
    renderChats();

    const dot = screen.getByLabelText("not on this server yet");
    expect(dot.className).not.toContain("bg-muted-foreground");
    expect(dot.className).toContain("border");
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
    The whole ask, in one case: *one* click. The dialog is hoisted out of the row precisely so that the
    roster refresh replacing the pending row cannot unmount it - so this asserts against a render where
    the row is still there, which is the harder of the two orders.
  */
  it("enrols and opens the spawn dialog from a single click", async () => {
    const user = userEvent.setup();
    const { daemon } = renderChats(controls(), relayStore({ idleLocal: true }));

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, workspaceId: "ws-1" });
    expect(daemon.restart).toHaveBeenCalled();
    expect(await screen.findByRole("dialog")).toBeDefined();
  });

  /*
    The machine exists on the relay after this click, but the daemon read its bindings at boot and has
    not rebooted, so the relay lists it *offline*. A spawn dialog aimed at it could only fail - so the
    banner is what the click produces, and the dialog waits for the restart.
  */
  it("does not open the spawn dialog while the restart is still owed", async () => {
    const user = userEvent.setup();
    renderChats();

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("status")).toBeDefined();
  });

  it("shows the CLI's own refusal and leaves the row clickable again", async () => {
    const user = userEvent.setup();
    const daemon = controls({
      actionError: "only an owner or admin can mint a workspace auth key",
      addThisMachine: vi.fn(async () => { throw new Error("only an owner or admin can mint a workspace auth key"); }),
    });
    renderChats(daemon);

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(screen.getByRole("alert").textContent).toContain("owner or admin");
    expect(screen.queryByRole("dialog")).toBeNull();
    // Re-enabled: a button that stayed disabled after a refusal makes the retry impossible.
    expect((screen.getByLabelText("add this machine to the workspace") as HTMLButtonElement).disabled).toBe(false);
  });

  /*
    `cadred` reads its bindings once at boot, and this client has no evidence the local daemon is idle
    (it never dialled it - a relay context is restored without one). So the enrolment stands and the
    restart is offered rather than taken.
  */
  it("offers the restart instead of taking it when idleness is unproven", async () => {
    const user = userEvent.setup();
    const { daemon } = renderChats();

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(daemon.restart).not.toHaveBeenCalled();
    const banner = screen.getByRole("status");
    expect(banner.textContent).toContain("restarts");
    await user.click(screen.getByRole("button", { name: "Restart now" }));
    expect(daemon.restart).toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });

  /*
    A daemon a contributor started with `cadre up` used to be untouchable here - §7.5's
    adopt-never-kill, withdrawn in #347 on the grounds that this app runs as the same user with the
    same token as `cadre daemon restart`. So provenance no longer decides; idleness does, and an idle
    daemon is restarted whoever started it, with no banner to read.
  */
  it("restarts an idle daemon it did not start, without asking", async () => {
    const user = userEvent.setup();
    const { daemon } = renderChats(
      controls({ status: { ...unboundDaemon(), canStop: false } }),
      relayStore({ idleLocal: true }),
    );

    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(daemon.restart).toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });
});
