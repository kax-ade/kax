import { act, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import userEvent from "@testing-library/user-event";
import type { OrgWorkspaceNode } from "@cadre/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AppProvider } from "../react/context.js";
import type { JoinedServer } from "../store/context.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import { LocalDaemonContext } from "../daemon/context.js";
import type { LocalDaemonControls } from "../daemon/useLocalDaemon.js";
import type { DaemonStatus, MachineAdded } from "../platform/localDaemon.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";

const SERVER: JoinedServer = {
  serverId: "http://a.example#u-a",
  relayUrl: "http://a.example",
  userId: "u-a",
  publicKey: "pk-a",
  secretKey: "sk-a",
  displayName: "Alpha",
};

function workspace(workspaceId: string, name: string): OrgWorkspaceNode {
  return { workspaceId, name, role: "owner", createdAt: "2026-06-25T00:00:00.000Z", projects: [] };
}

/** A joined server, active, with the roster a connected one would have delivered. */
function seed(roster: OrgWorkspaceNode[] | undefined) {
  const store = createSessionStore();
  store.getState().addServer(SERVER);
  store.getState().ensureContextForServer(SERVER);
  store.getState().setActiveScope({ contextId: SERVER.serverId });
  if (roster) store.getState().setOrgTree({ workspaces: roster }, SERVER.serverId);

  const createWorkspace = vi.fn(async (name: string) => workspace(`ws-new-${name}`, name));
  const controller = {
    createWorkspace,
    joinWorkspace: vi.fn(async () => {}),
    switchContext: vi.fn(async () => {}),
    // Stubbed because enrolling calls it: the relay has a new machine and the roster has to be
    // re-fetched. Absent, it throws a TypeError that the dialog reports as a failed enrolment - which
    // looks exactly like the success path it is not.
    connectRelayFanout: vi.fn(async () => {}),
  } as unknown as Controller;
  return { store, controller, createWorkspace };
}

/** Running, unbound to this relay, and this app may restart it - the state that produces the offer. */
function busyDaemon(): LocalDaemonControls {
  const added: MachineAdded = {
    machineId: "m-this-box",
    workspaceId: "ws-keyed",
    bindingId: "b-new",
    name: "dee-laptop",
    membership: { userId: "u-a", role: "member" },
    bindingWritten: true,
  };
  const status: DaemonStatus = {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop: true,
    info: {
      pid: 4242,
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
  return {
    available: true,
    status,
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
    addThisMachine: vi.fn(async () => added),
  };
}

function createButton(): HTMLButtonElement {
  return screen.getByRole("button", { name: "Create workspace" }) as HTMLButtonElement;
}

function mount(
  store: ReturnType<typeof createSessionStore>,
  controller: Controller,
  daemon?: LocalDaemonControls,
  onClose: () => void = () => {},
) {
  // No provider by default: `LocalDaemonContext` is inert without one, which is the web build and is
  // also every case here that is not about enrolling.
  const dialog = <WorkspaceDialog onClose={onClose} />;
  return render(
    <AppProvider value={{ store, controller }}>
      {daemon ? <LocalDaemonContext.Provider value={daemon}>{dialog}</LocalDaemonContext.Provider> : dialog}
    </AppProvider>,
  );
}

/**
 * A name that is already on the rail cannot be created again.
 *
 * The guard is refused *before* the call, not reported after it: `createWorkspace` returning a
 * workspace means one now exists, and a message at that point is an epitaph rather than a guard.
 * So every assertion here is about `createWorkspace` never being reached.
 */
describe("WorkspaceDialog duplicate names", () => {
  beforeEach(() => localStorage.clear());

  it("refuses a name the server already has, naming the existing spelling", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-acme", "Acme")]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Acme");

    expect((await screen.findByRole("alert")).textContent).toBe(
      "“Acme” is already a workspace on this server.",
    );
    expect(createButton().disabled).toBe(true);
    await user.keyboard("{Enter}");
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  /*
   * Case and stray whitespace do not make a new workspace. The name is a label read off a 60px
   * rail, and "acme" beside "Acme" is two icons nobody can tell apart - which is the confusion the
   * guard exists to prevent, not a spelling technicality.
   */
  it.each([["acme"], ["  ACME  "], ["Acme  App"]])(
    "treats %j as the name it normalizes to",
    async (typed) => {
      const user = userEvent.setup();
      const { store, controller, createWorkspace } = seed([
        workspace("ws-acme", "Acme"),
        workspace("ws-acme-app", "Acme App"),
      ]);
      mount(store, controller);

      await user.type(screen.getByLabelText("new workspace name"), typed);

      expect(await screen.findByRole("alert")).not.toBeNull();
      expect(createButton().disabled).toBe(true);
      expect(createWorkspace).not.toHaveBeenCalled();
    },
  );

  /*
   * Two spellings of the same word, neither of them typed on purpose. A name copied off a Mac
   * arrives decomposed, and a name pasted from a web page can carry a zero-width space; both render
   * on the rail as exactly the name that is already there, which is the confusion this guard is for.
   */
  it.each([
    ["Café", "Café"],
    ["Ac​me", "Acme"],
  ])("treats %j as the invisible-character twin of %j", async (typed, existing) => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-x", existing)]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), typed);

    expect(await screen.findByRole("alert")).not.toBeNull();
    expect(createButton().disabled).toBe(true);
    expect(createWorkspace).not.toHaveBeenCalled();
  });

  it("still creates a name the server does not have", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([workspace("ws-acme", "Acme")]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Preview Team");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Preview Team"));
  });

  /*
   * No roster, no refusal. While the server is not connected the client has only pins, which carry
   * ids and not names - so refusing here would mean refusing on a guess, and the one thing worse
   * than a duplicate workspace is being unable to make a workspace that does not exist.
   */
  it("does not refuse when the server has sent no roster", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed(undefined);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Acme");
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Create workspace" }));

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Acme"));
  });
});

/**
 * The Join box takes an auth key as well as an invite code, and which of the two calls it makes is not
 * always a guess.
 *
 * A bare paste claims nothing, so the shape is guessed at and the other call is tried when the guess
 * turns out wrong. A `cadre://join?key=` link *says* which kind it carries - and there the fallback is
 * not a second chance, it is a workspace **bearer key** posted to the invite-redeem endpoint on the way
 * to reporting a failure the first call already explained.
 *
 * No daemon provider here on purpose: `LocalDaemonContext` defaults to inert, so the enrolment fails
 * for certain, which is precisely the state in which a fallback would fire.
 */
describe("WorkspaceDialog join secrets", () => {
  beforeEach(() => localStorage.clear());

  const KEY = "k".repeat(43);

  async function join(typed: string) {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    mount(store, controller);

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite code"), typed);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));
    return controller;
  }

  it("never redeems a key the link named as one, even when enrolling fails", async () => {
    const controller = await join(`cadre://join?key=${KEY}&relay=http://a.example`);

    // The enrolment failed - that is the point of mounting without a daemon - and the message says so.
    await waitFor(() => expect(screen.getByText(/cannot add a machine/)).toBeDefined());
    expect(controller.joinWorkspace).not.toHaveBeenCalled();
  });

  /*
   * The other half of the same rule: a bare paste carries no claim, so 43 characters of base64url is a
   * guess, and the guess being wrong has to cost a round trip rather than a refusal. Relay-minted
   * secrets are opaque here; a client that validated their shape would start refusing ones the relay
   * accepts.
   */
  it("falls back to redeeming a bare paste whose shape was guessed wrong", async () => {
    const controller = await join(KEY);

    await waitFor(() => expect(controller.joinWorkspace).toHaveBeenCalledWith(KEY));
  });

  /*
    A key redeemed while something was running on the daemon. `cadred` reads its bindings at boot, so
    the machine is on the relay and still offline until it restarts - and this is the only surface that
    can say so, because the paste happened here and the sidebar's own banner belongs to a different
    hook instance. So the dialog stays open on purpose: closing it would leave the user with a machine
    that is inexplicably not there.
  */
  it("keeps the dialog open to say the enrolled machine is waiting for a restart", async () => {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    // Connected, roster answered, one session alive: the daemon is provably *busy*, so the restart is
    // offered rather than taken.
    store.getState().setConnection("connected", undefined, "local");
    store.getState().applyEvent(
      {
        type: "session.list.result",
        sessions: [{
          sessionId: "s-1",
          machineId: "local",
          vendor: "claude",
          cwd: "C:/work/cadre",
          name: "",
          status: "running",
          startedAt: "2026-06-15T09:00:00.000Z",
          lastSeq: -1,
          state: "alive",
        }],
      },
      "local",
    );
    /*
      A host that really unmounts on close, rather than a spy that records one - because the two are
      not the same test. `restartPending` flips inside `enrol`, one microtask before the close would
      run, so a spy-only assertion can be satisfied by a render that happens *before* the close and
      passes either way. Unmounting is what production does with `onClose`, and a banner that survives
      it is the only proof the dialog stayed.
    */
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? <WorkspaceDialog onClose={() => setOpen(false)} /> : <p>closed</p>;
    }
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={busyDaemon()}>
          <Host />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite code"), `cadre://join?key=${KEY}`);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    const banner = await screen.findByRole("status");
    expect(banner.textContent).toContain("restarts");
    expect(screen.getByRole("button", { name: "Restart now" })).toBeDefined();
    /*
      Then let the rest of the submit run. `restartPending` flips *inside* `enrol`, a microtask before
      the dialog would close, so the banner is on screen either way at the line above - and asserting
      there proves nothing. What is being asserted is that the close never comes.
    */
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    expect(screen.queryByText("closed")).toBeNull();
    expect(screen.getByRole("status")).toBeDefined();
  });
});
