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
import { MachineSwitcher } from "./MachineSwitcher.js";

/**
 * The click the whole of #51 exists for: join a server, join a workspace, add your own box, work.
 *
 * These render the real `ChatList` rather than the button alone, because the interesting part is not
 * the button - it is that enrollment is offered without pretending the unregistered box is a machine
 * in the roster, and that one click both enrols it and opens a draft.
 *
 * The `MachineSwitcher` is rendered beside it because **the roster is its menu** since the
 * 2026-09-12 inversion. The ONLINE / OFFLINE groups the negative half of these cases used to read
 * are gone with the machine headings, so "not in the roster" is now a claim about what that menu
 * offers, and a tree holding only the list could no longer make it either way.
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
    autoRestart: null,
    dismissAutoRestart: vi.fn(),
    addThisMachine: vi.fn(async () => ADDED),
    ...over,
  };
}

function orgTree(trustMode: "trusted" | "private" = "trusted"): OrgTree {
  return {
    workspaces: [
      {
        workspaceId: "ws-1",
        name: "Core",
        role: "owner",
        trustMode,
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
function relayStore(options: { machineIds?: string[]; idleLocal?: boolean; trustMode?: "trusted" | "private" } = {}) {
  const machineIds = options.machineIds ?? [];
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (options.idleLocal === true) {
    store.getState().setConnection("connected", undefined, "local");
    store.getState().applyEvent({ type: "session.list.result", sessions: [] }, "local");
  }
  store.getState().setOrgTree(orgTree(options.trustMode), SERVER_ID);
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
          <MachineSwitcher />
          <ChatList onOpenSession={vi.fn()} />
        </LocalDaemonContext.Provider>
      </AppProvider>
    </PlatformProvider>,
  );
  return { daemon, store, controller };
}

beforeEach(() => localStorage.clear());

describe("the add-this-machine callout", () => {
  /*
    The offer, and the roster it must not have joined.

    Not "offline", which is how the original bug was reported: "my machine showed up but it's
    offline". Saying that about a pending machine sends the reader off to go look at the box, when the
    truth is that nothing has added it yet and the fix is the button immediately beside it.

    It used to be said by a row's own dot -- a hollow ring labelled "not on this server yet", drawn
    deliberately unlike the filled `bg-muted-foreground` of a genuinely unreachable machine, because
    at that point the colour *was* the message. Then by position, under neither the ONLINE nor the
    OFFLINE heading. Both surfaces are gone with the machine headings, so the claim is made where the
    roster now lives: this box is somewhere you can **enrol**, not somewhere you can already switch
    to, and the switcher's menu is what says which of the two it is.
  */
  it("offers enrollment without adding this box to an empty roster", async () => {
    const user = userEvent.setup();
    renderChats();

    expect(screen.getByText("Work from this machine")).toBeDefined();
    expect(screen.getByLabelText("add this machine to the workspace")).toBeDefined();

    expect(screen.getByLabelText("Switch machine").textContent).not.toContain("dee-laptop");
    await user.click(screen.getByLabelText("Switch machine"));
    expect(screen.queryByLabelText("show dee-laptop")).toBeNull();
  });

  /*
    The same claim with something else already on the roster, which is the case the first one cannot
    make: an empty menu offers nothing by definition, so only a populated one can show that this box
    was left out of a list that was otherwise being filled.

    The callout is asserted present rather than positioned. It used to be checked for *not being
    inside* the online-machines group, because the group and the callout were both drawn by the chat
    list and folding one into the other was a reachable mistake; the roster is a different component
    in a different part of the window now, so containment would be true by construction and would
    fence nothing.
  */
  // A disabled Button takes neither pointer nor focus, so the reason it is off is said on screen.
  it("says why it cannot add while the relay is unreachable", () => {
    const store = relayStore();
    store.getState().setRelayReachability("offline", SERVER_ID);
    renderChats(controls(), store);
    const button = screen.getByLabelText("add this machine to the workspace");
    const why = (button.getAttribute("aria-describedby") ?? "").split(" ").map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
    expect(why.trim().length).toBeGreaterThan(0);
  });

  it("keeps the callout outside a populated machine roster", async () => {
    const user = userEvent.setup();
    renderChats(controls(), relayStore({ machineIds: ["m-other"] }));

    expect(screen.getByRole("complementary", { name: "Work from this machine" })).toBeDefined();

    await user.click(screen.getByLabelText("Switch machine"));
    expect(await screen.findByLabelText("show Studio")).toBeDefined();
    expect(screen.queryByLabelText("show dee-laptop")).toBeNull();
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
  it("requires explicit trusted-relay consent before enrolling into a trusted workspace (#981)", async () => {
    const user = userEvent.setup();
    const { daemon, store } = renderChats(controls(), relayStore({ idleLocal: true, trustMode: "trusted" }));

    const button = screen.getByLabelText("add this machine to the workspace") as HTMLButtonElement;
    expect(button.disabled).toBe(true);

    await user.click(screen.getByRole("checkbox"));
    expect(button.disabled).toBe(false);
    await user.click(button);

    expect(daemon.addThisMachine).toHaveBeenCalledWith({
      relayUrl: RELAY_URL,
      workspaceId: "ws-1",
      trustRelay: true,
    });
    // Nothing else. The daemon watches `bindings/` and starts the uplink itself.
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(store.getState().drafts["m-this-box"]).toEqual({ machineId: "m-this-box" });
  });

  it("enrols into a private workspace from a single click with no trusted-relay checkbox (#981)", async () => {
    const user = userEvent.setup();
    const { daemon, store } = renderChats(controls(), relayStore({ idleLocal: true, trustMode: "private" }));

    expect(screen.queryByRole("checkbox")).toBeNull();
    await user.click(screen.getByLabelText("add this machine to the workspace"));

    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, workspaceId: "ws-1" });
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(store.getState().drafts["m-this-box"]).toEqual({ machineId: "m-this-box" });
  });

  it("resets trusted-relay consent when switching to another trusted workspace (#981)", async () => {
    const user = userEvent.setup();
    const store = relayStore({ trustMode: "trusted" });
    store.getState().setOrgTree(
      {
        workspaces: [
          ...orgTree("trusted").workspaces,
          {
            workspaceId: "ws-2",
            name: "Second",
            role: "owner",
            trustMode: "trusted",
            createdAt: "2026-06-25T00:00:00.000Z",
            projects: [],
          },
        ],
      },
      SERVER_ID,
    );
    renderChats(controls(), store);

    const checkbox = screen.getByRole("checkbox") as HTMLInputElement;
    const button = screen.getByLabelText("add this machine to the workspace") as HTMLButtonElement;
    await user.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(button.disabled).toBe(false);

    // Switching workspaces must require fresh consent for the newly selected workspace.
    const { act } = await import("@testing-library/react");
    act(() => {
      store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-2" });
    });
    expect((screen.getByRole("checkbox") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("add this machine to the workspace") as HTMLButtonElement).disabled).toBe(true);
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

    await user.click(screen.getByRole("checkbox"));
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

    await user.click(screen.getByRole("checkbox"));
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

    await user.click(screen.getByRole("checkbox"));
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
