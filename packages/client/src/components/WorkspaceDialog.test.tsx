import { render, screen, waitFor } from "@testing-library/react";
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
import { workspaceInviteLink } from "../relay/invite.js";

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
    autoRestart: null,
    dismissAutoRestart: vi.fn(),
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

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Preview Team", "trusted"));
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

    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Acme", "trusted"));
  });
});

/**
 * The Join box takes an auth key as well as an invite code, and what decides which call it makes is
 * whether *anything identified* the secret — not which of the two it resembles.
 *
 * A `cadre://join?key=` link says which kind it carries. A bare paste says nothing, but the two
 * formats do not overlap (10 base32 characters against 43 of base64url), so a shape the classifier
 * calls definite is as good as a claim: the fallback there could only ever fire when the first call
 * failed for an unrelated reason, and its whole effect was to post the secret to a second endpoint that
 * could not use it, where it lands in that endpoint's request logs.
 *
 * A paste matching **neither** format still goes to both, and that is the part deliberately kept.
 * Relay-minted secrets are opaque here; nothing refuses a shape, so a format the relay adds tomorrow
 * keeps working.
 *
 * No daemon provider in most of these on purpose: `LocalDaemonContext` defaults to inert, so the
 * enrolment fails for certain, which is precisely the state in which a fallback would fire.
 */
describe("WorkspaceDialog join secrets", () => {
  beforeEach(() => localStorage.clear());

  const KEY = "k".repeat(43);

  async function join(typed: string) {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    mount(store, controller);

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite link or code"), typed);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));
    return controller;
  }

  /*
   * The link the invite page actually hands out (#138), built by the same function that page uses,
   * so the producer and this reader cannot drift apart unnoticed. Every other case in this block
   * pastes a `key=` link or a bare secret; nothing covered a teammate pasting a `code=` link, which
   * is the alpha's whole "invite a teammate" step.
   */
  it("redeems the invite link the invite page mints, sending only its code", async () => {
    const controller = await join(workspaceInviteLink(SERVER.relayUrl, "ABCDEFGH23"));

    await waitFor(() => expect(controller.joinWorkspace).toHaveBeenCalledWith("ABCDEFGH23"));
    expect(controller.joinWorkspace).toHaveBeenCalledTimes(1);
  });

  /*
   * A link for another relay is refused before any call, because the code would be redeemed on the
   * server this dialog is on, where it is not valid, and the failure would read as a bad code.
   */
  it("refuses a link for another relay instead of redeeming its code here", async () => {
    const controller = await join(workspaceInviteLink("https://elsewhere.example", "ABCDEFGH23"));

    await waitFor(() =>
      expect(screen.getByText("That invite is for https://elsewhere.example. Join that server first.")).toBeDefined(),
    );
    expect(controller.joinWorkspace).not.toHaveBeenCalled();
  });

  it("tells the reader the box takes the link as well as the code", async () => {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    mount(store, controller);

    await user.click(screen.getByRole("tab", { name: "Join" }));

    expect(screen.getByText("Invite link or code")).toBeDefined();
    expect(screen.getByText(/Paste the invite link or code/)).toBeDefined();
  });

  it("never redeems a key the link named as one, even when enrolling fails", async () => {
    const controller = await join(`cadre://join?key=${KEY}&relay=http://a.example`);

    // The enrolment failed - that is the point of mounting without a daemon - and the message says so.
    await waitFor(() => expect(screen.getByText(/cannot add a machine/)).toBeDefined());
    expect(controller.joinWorkspace).not.toHaveBeenCalled();
  });

  /*
   * **The narrowing.** A bare paste of 43 base64url characters cannot be an invite code under today's
   * formats, so a failed enrolment is a failed enrolment - not a reason to hand a workspace bearer key
   * to the invite-redeem endpoint. This used to fall back and this asserts that it no longer does.
   *
   * Delete the `shape !== "unknown"` branch in `WorkspaceDialog` and this goes red: `joinWorkspace`
   * gets the key.
   */
  it("does not offer a bare auth key to the invite endpoint when the enrolment fails", async () => {
    const controller = await join(KEY);

    await waitFor(() => expect(screen.getByText(/cannot add a machine/)).toBeDefined());
    expect(controller.joinWorkspace).not.toHaveBeenCalled();
  });

  /*
   * The same rule in the other direction, which the old fallback also got wrong: a 10-character
   * base32 code cannot be an auth key, so a rejected invite must not then be redeemed as one.
   */
  it("does not offer a bare invite code to the enrolment endpoint when the join fails", async () => {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    (controller.joinWorkspace as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("that invite has expired"),
    );
    const daemon = busyDaemon();
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={daemon}>
          <WorkspaceDialog onClose={vi.fn()} />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite link or code"), "ABCDEFGH23");
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => expect(screen.getByText("that invite has expired")).toBeDefined());
    expect(daemon.addThisMachine).not.toHaveBeenCalled();
  });

  /*
   * And a paste that is neither shape still tries both, because refusing shapes is what this file is
   * not allowed to start doing. The relay is the only party that knows what it minted.
   */
  it("still tries both calls for a paste matching neither format", async () => {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    (controller.joinWorkspace as ReturnType<typeof vi.fn>).mockRejectedValue(
      new Error("no such invite"),
    );
    const daemon = busyDaemon();
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={daemon}>
          <WorkspaceDialog onClose={vi.fn()} />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite link or code"), "a-secret-of-some-other-shape");
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => expect(daemon.addThisMachine).toHaveBeenCalled());
    expect(controller.joinWorkspace).toHaveBeenCalledWith("a-secret-of-some-other-shape");
  });

  /*
    A key redeemed on a daemon with work on it. This used to keep the dialog open to carry a banner -
    "the machine is on the relay and offline until the daemon restarts" - because `cadred` read its
    bindings at boot. It reconciles them while it runs now, so a successful paste has nothing left to
    explain and the dialog closes like every other success.
  */
  it("closes on a successful key paste, with no restart to explain", async () => {
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    // Connected, roster answered, one session alive: provably *busy*, which is the state that used to
    // produce the banner instead of a close.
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
    // A host that really unmounts on close rather than a spy that records one: what is asserted is
    // that the dialog goes away, which only an unmount shows.
    function Host() {
      const [open, setOpen] = useState(true);
      return open ? <WorkspaceDialog onClose={() => setOpen(false)} /> : <p>closed</p>;
    }
    const daemon = busyDaemon();
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={daemon}>
          <Host />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite link or code"), `cadre://join?key=${KEY}`);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => expect(screen.getByText("closed")).toBeDefined());
    expect(daemon.addThisMachine).toHaveBeenCalled();
    // Nothing was stopped or started on the way. The uplink comes up by itself.
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(screen.queryByRole("status")).toBeNull();
  });
});

/**
 * Both workspace trust modes are creatable (#981): `trusted` is the default, and `private`
 * (zero-trust, end-to-end encrypted) passes `trustMode: "private"` through `createWorkspace`.
 */
describe("WorkspaceDialog trust mode", () => {
  beforeEach(() => localStorage.clear());

  it("defaults to trusted relay and lets the user select private (end-to-end encrypted)", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([]);
    mount(store, controller);

    const trusted = screen.getByRole("radio", { name: /Trusted relay/ }) as HTMLInputElement;
    const privateMode = screen.getByRole("radio", { name: /Private \(end-to-end encrypted\)/ }) as HTMLInputElement;
    expect(trusted.checked).toBe(true);
    expect(privateMode.disabled).toBe(false);
    expect(privateMode.checked).toBe(false);

    await user.click(privateMode);
    expect(privateMode.checked).toBe(true);

    await user.type(screen.getByLabelText("new workspace name"), "Vault Team");
    await user.click(createButton());
    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Vault Team", "private"));
  });

  it("passes trusted when creating with the default selection", async () => {
    const user = userEvent.setup();
    const { store, controller, createWorkspace } = seed([]);
    mount(store, controller);

    await user.type(screen.getByLabelText("new workspace name"), "Alpha Team");
    await user.click(createButton());
    await waitFor(() => expect(createWorkspace).toHaveBeenCalledWith("Alpha Team", "trusted"));
  });

  it("prompts for explicit trusted-relay consent when a key-based join requires --trust-relay", async () => {
    const key = "k".repeat(43);
    const user = userEvent.setup();
    const { store, controller } = seed([]);
    const addThisMachine = vi
      .fn()
      .mockRejectedValueOnce(new Error("trusted workspace requires consent; re-run with --trust-relay"))
      .mockResolvedValueOnce({
        machineId: "m-new",
        workspaceId: "ws-1",
        bindingId: "b-1",
        name: "laptop",
        membership: { userId: "u-1", role: "member" },
        bindingWritten: true,
      });
    const daemon = busyDaemon();
    daemon.addThisMachine = addThisMachine;
    const onClose = vi.fn();
    render(
      <AppProvider value={{ store, controller }}>
        <LocalDaemonContext.Provider value={daemon}>
          <WorkspaceDialog onClose={onClose} />
        </LocalDaemonContext.Provider>
      </AppProvider>,
    );

    await user.click(screen.getByRole("tab", { name: "Join" }));
    await user.type(screen.getByLabelText("invite link or code"), `cadre://join?key=${key}`);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    const consent = await screen.findByRole("checkbox");
    expect((screen.getByRole("button", { name: "Join workspace" }) as HTMLButtonElement).disabled).toBe(true);

    await user.click(consent);
    expect((screen.getByRole("button", { name: "Join workspace" }) as HTMLButtonElement).disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Join workspace" }));

    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(addThisMachine).toHaveBeenLastCalledWith({
      relayUrl: SERVER.relayUrl,
      authKey: key,
      trustRelay: true,
    });
  });
});
