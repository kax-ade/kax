import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
import { onMachineRosterStale } from "../relay/registry.js";
import type { Controller } from "../store/controller.js";
import { createSessionStore } from "../store/store.js";
import type { DaemonStatus, MachineAdded } from "../platform/localDaemon.js";
import { LocalDaemonContext } from "./context.js";
import type { LocalDaemonControls } from "./useLocalDaemon.js";
import { useEnrolThisMachine, type EnrolThisMachine } from "./useEnrolThisMachine.js";

const RELAY_URL = "http://relay.test";
/** What `deriveServerId` produces: contexts are keyed by this, never by the relay url. */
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

type Binding = NonNullable<NonNullable<DaemonStatus["info"]>["bindings"]>[number];

function binding(over: Partial<Binding> = {}): Binding {
  return { bindingId: "b-1", relayUrl: RELAY_URL, machineId: "m-old", workspaceId: "ws-1", ...over };
}

function running(bindings: Binding[] | undefined, canStop = true): DaemonStatus {
  return {
    state: "running",
    url: "ws://127.0.0.1:7878",
    canStop,
    info: {
      pid: 61176,
      port: 7878,
      stateDir: "C:/Users/dev/.cadre",
      logFile: "C:/Users/dev/.cadre/logs/daemon.log",
      startedBy: canStop ? "app" : "cli",
      cadreVersion: "0.1.0",
      protocolVersion: "0.1.0",
      nodeVersion: "none",
      capabilities: ["claude"],
      ...(bindings === undefined ? {} : { bindings }),
    },
  };
}

const STOPPED: DaemonStatus = { state: "stopped", url: "ws://127.0.0.1:7878", canStart: true };

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: "s-1",
    machineId: "local",
    vendor: "claude",
    cwd: "C:/work/cadre",
    name: "",
    status: "running",
    startedAt: "2026-06-15T09:00:00.000Z",
    lastSeq: -1,
    state: "alive",
    ...over,
  };
}

function controls(over: Partial<LocalDaemonControls> = {}): LocalDaemonControls {
  return {
    available: true,
    status: running([]),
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

/**
 * A store looking at a relay context, which is the only place the offer exists at all.
 *
 * `local` is left un-dialled by default because that is the ambiguous case in production and the one
 * worth defaulting to: `bootConnect` does not dial the daemon when a relay context is restored, so an
 * empty session map usually means "never asked" rather than "nothing running".
 */
function relayStore(options: { localConnected?: boolean; localSessions?: SessionSummary[] } = {}) {
  const store = createSessionStore();
  store.getState().addServer(RELAY_USER);
  store.getState().ensureContextForServer(RELAY_USER);
  store.getState().setActiveScope({ contextId: SERVER_ID, workspaceId: "ws-1" });
  if (options.localConnected === true) store.getState().setConnection("connected", undefined, "local");
  if (options.localSessions !== undefined) {
    store.getState().applyEvent({ type: "session.list.result", sessions: options.localSessions }, "local");
  }
  return store;
}

function stubController(): Controller {
  return { connectRelayFanout: vi.fn() } as unknown as Controller;
}

function mount(
  daemon: LocalDaemonControls,
  store: ReturnType<typeof createSessionStore> = relayStore(),
  controller: Controller = stubController(),
) {
  const seen: { current: EnrolThisMachine | null } = { current: null };
  function Probe() {
    seen.current = useEnrolThisMachine({ label: "This machine" });
    return null;
  }
  render(
    <AppProvider value={{ store, controller }}>
      <LocalDaemonContext.Provider value={daemon}>
        <Probe />
      </LocalDaemonContext.Provider>
    </AppProvider>,
  );
  return { seen, store, controller };
}

describe("useEnrolThisMachine, the offer", () => {
  it("offers this machine when the running daemon carries no binding for the relay", () => {
    const { seen } = mount(controls({ status: running([]) }));
    expect(seen.current?.pending).toEqual({ name: "This machine", enrolledMachineIds: [] });
  });

  it("offers nothing once a binding serves this relay and workspace", () => {
    const { seen } = mount(controls({ status: running([binding()]) }));
    expect(seen.current?.pending).toBeUndefined();
  });

  /*
    The case that costs a second machine row on the relay if it goes wrong. A probe that has not
    answered, and a daemon too old to report its bindings, are both "I do not know" - and offering an
    enrolment on a guess redeems a second key for a box that already has one.
  */
  it("offers nothing while the answer is unknown rather than guessing", () => {
    expect(mount(controls({ status: null })).seen.current?.pending).toBeUndefined();
    expect(mount(controls({ status: running(undefined) })).seen.current?.pending).toBeUndefined();
  });

  it("offers nothing where there is no daemon to enrol", () => {
    const { seen } = mount(controls({ available: false, status: null }));
    expect(seen.current?.pending).toBeUndefined();
  });

  it("offers nothing in a local context, which has no relay to enrol on", () => {
    const store = relayStore();
    store.getState().setActiveScope({ contextId: "local" });
    const { seen } = mount(controls({ status: running([]) }), store);
    expect(seen.current?.pending).toBeUndefined();
  });

  /*
    A box enrolled for a *sibling* workspace on the same relay is genuinely unbound for this one, so
    the offer stands - but the relay already lists that machine, and enrolling again would put a second
    row beside it. The ids travel with the offer so the roster can suppress it.
  */
  it("carries the machine ids this relay already knows this box by", () => {
    const { seen } = mount(controls({
      status: running([
        binding({ bindingId: "b-sibling", machineId: "m-sibling", workspaceId: "ws-other" }),
        binding({ bindingId: "b-elsewhere", machineId: "m-elsewhere", relayUrl: "http://other.test" }),
      ]),
    }));
    expect(seen.current?.pending).toEqual({ name: "This machine", enrolledMachineIds: ["m-sibling"] });
  });

  /*
    The reported bug, end to end: a stopped daemon used to offer to enrol a box that was already on
    the relay.

    `bindingState` answered from `state !== "running"` alone and said "unbound", while
    `enrolledMachineIds` came from the same absent `info.bindings` and came back empty -- so the
    trigger fired and the guard, sharing its blind spot, could not stop it. The sidebar drew a
    "This machine" row beside that very box's own row, and redeeming it would have minted a second,
    undeletable machine on the relay. The binding directory is reported whatever the daemon is
    doing, so both halves can now see it.
  */
  it("offers nothing for a stopped daemon whose binding directory already serves this workspace", () => {
    const { seen } = mount(controls({
      status: { state: "stopped", url: "ws://127.0.0.1:7878", configuredBindings: [binding()] },
    }));
    expect(seen.current?.pending).toBeUndefined();
  });

  /*
    And when the box is enrolled here only for a *sibling* workspace, the offer stands - but it must
    now carry the id, which is what lets the roster suppress a second row. Empty was the whole defect.
  */
  it("carries the ids from the binding directory when the daemon is not running", () => {
    const { seen } = mount(controls({
      status: {
        state: "stopped",
        url: "ws://127.0.0.1:7878",
        configuredBindings: [binding({ machineId: "m-sibling", workspaceId: "ws-other" })],
      },
    }));
    expect(seen.current?.pending).toEqual({ name: "This machine", enrolledMachineIds: ["m-sibling"] });
  });
});

describe("useEnrolThisMachine, the click", () => {
  it("enrols against the active relay and workspace, then refreshes the roster", async () => {
    const daemon = controls();
    const { seen, controller } = mount(daemon);

    let outcome: unknown;
    await act(async () => { outcome = await seen.current!.enrol(); });

    // Just the id. There is nothing to defer: the running daemon reconciles `bindings/` and brings
    // the uplink up on its own, so the caller may open a spawn flow immediately.
    expect(outcome).toEqual({ machineId: "m-this-box" });
    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, workspaceId: "ws-1" });
    expect(controller.connectRelayFanout).toHaveBeenCalled();
  });

  /*
    The roster and the pool are two different things, and only one of them lists machines.

    `connectRelayFanout` redials the pool, which is what puts the new machine's *sessions* on the
    wire; the roster is a `GET /machines` owned by the registry, and no redial touches it. The
    consequence of asking for only the first was the whole of the reported defect: you enrolled your
    own box and the sidebar went on offering to enrol it, until the app was restarted.
  */
  it("asks for the machine roster again, which no redial does", async () => {
    const daemon = controls();
    const { seen } = mount(daemon);
    const asked = vi.fn();
    const off = onMachineRosterStale(asked);
    try {
      await act(async () => { await seen.current!.enrol(); });
      expect(asked).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it("does not ask for the roster when the enrolment was refused", async () => {
    const daemon = controls({
      addThisMachine: vi.fn(async () => { throw new Error("refused"); }),
    });
    const { seen } = mount(daemon);
    const asked = vi.fn();
    const off = onMachineRosterStale(asked);
    try {
      await act(async () => { await seen.current!.enrol(); });
      expect(asked).not.toHaveBeenCalled();
    } finally {
      off();
    }
  });

  /*
    No workspace on the key path, and it is not tidiness. The CLI uses `--workspace` as the id for its
    already-enrolled short-circuit, so a key minted for a sibling workspace would be compared against
    the one this window happens to be showing and skipped as a duplicate. The key names the workspace.
  */
  it("sends a pasted key with no workspace, so the key alone decides which one", async () => {
    const daemon = controls();
    const { seen } = mount(daemon);

    await act(async () => { await seen.current!.enrol("k".repeat(43)); });

    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, authKey: "k".repeat(43) });
  });

  it("hands back the CLI's own sentence, and does not refresh a roster that did not change", async () => {
    const daemon = controls({
      addThisMachine: vi.fn(async () => {
        throw new Error("only an owner or admin can mint a workspace auth key");
      }),
      restart: vi.fn(),
    });
    const { seen, controller } = mount(daemon);

    let outcome: unknown;
    await act(async () => { outcome = await seen.current!.enrol(); });

    expect(outcome).toEqual({ problem: "only an owner or admin can mint a workspace auth key" });
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(controller.connectRelayFanout).not.toHaveBeenCalled();
  });

  /**
   * **The rework, as an assertion.** A running daemon is left strictly alone: it watches `bindings/`
   * and starts the uplink itself, so there is nothing for this hook to stop, start or offer.
   *
   * This used to be the branch that took a restart when it could prove the daemon was idle and put a
   * banner up when it could not. Both are gone; the daemon never restarts for an enrolment.
   */
  it("never touches a running daemon, whatever it might be running", async () => {
    for (const store of [
      // Idle and provably so, which used to be the case that earned a silent restart.
      relayStore({ localConnected: true, localSessions: [] }),
      // Busy, which used to earn the banner.
      relayStore({ localConnected: true, localSessions: [session()] }),
      // Never dialled, which used to earn the banner too.
      relayStore(),
    ]) {
      const daemon = controls();
      const { seen } = mount(daemon, store);

      let outcome: unknown;
      await act(async () => { outcome = await seen.current!.enrol(); });

      expect(outcome).toEqual({ machineId: "m-this-box" });
      expect(daemon.restart).not.toHaveBeenCalled();
      expect(daemon.stop).not.toHaveBeenCalled();
      expect(daemon.start).not.toHaveBeenCalled();
    }
  });

  /*
    The one branch that survives, and it is not a restart. A daemon that is not running carries no
    uplink and has nothing watching `bindings/`, so the binding sits inert until something boots -
    and a start interrupts nothing by definition, because the process is not there.
  */
  it("starts a stopped daemon, because a binding nothing is watching stays inert", async () => {
    const daemon = controls({ status: STOPPED });
    const { seen } = mount(daemon);

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.start).toHaveBeenCalled();
    expect(daemon.restart).not.toHaveBeenCalled();
  });

  /*
    Except when the port is held by a stranger. `canOfferStart` is false there, and a start would be a
    second daemon fighting for a port rather than a fix - the conflict is a thing to report.
  */
  it("does not start a daemon whose port is held by something else", async () => {
    const daemon = controls({
      status: { state: "failed", url: "ws://127.0.0.1:7878", canStart: false },
    });
    const { seen } = mount(daemon);

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.start).not.toHaveBeenCalled();
  });
});
