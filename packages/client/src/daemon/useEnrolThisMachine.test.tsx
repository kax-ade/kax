import { act, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { SessionSummary } from "@cadre/protocol";
import { AppProvider } from "../react/context.js";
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
});

describe("useEnrolThisMachine, the click", () => {
  it("enrols against the active relay and workspace, then refreshes the roster", async () => {
    const daemon = controls();
    const { seen, controller } = mount(daemon);

    let outcome: unknown;
    await act(async () => { outcome = await seen.current!.enrol(); });

    // `restartDeferred`, because this store never dialled the local daemon: the enrolment stands but the
    // machine is offline until a restart, which is the caller's cue not to open a spawn flow against it.
    expect(outcome).toEqual({ machineId: "m-this-box", restartDeferred: true });
    expect(daemon.addThisMachine).toHaveBeenCalledWith({ relayUrl: RELAY_URL, workspaceId: "ws-1" });
    expect(controller.connectRelayFanout).toHaveBeenCalled();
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
    expect(seen.current?.restartPending).toBe(false);
  });
});

/*
  `cadred` reads its bindings once, at boot, so an enrolment is invisible until the daemon restarts -
  and a stop is graceful-then-force whatever is running under it. So the rule is "restart when idle,
  ask otherwise", with *positive evidence of idleness only*: a needless click is an annoyance, and a
  silent restart through somebody's running agent destroys work.
*/
describe("useEnrolThisMachine, the restart", () => {
  it("restarts silently when connected to its own daemon and nothing is running", async () => {
    const daemon = controls();
    const { seen } = mount(daemon, relayStore({ localConnected: true, localSessions: [] }));

    let outcome: unknown;
    await act(async () => { outcome = await seen.current!.enrol(); });

    expect(daemon.restart).toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(false);
    // Nothing deferred, so the caller may go straight on to spawning: the uplink is on its way up.
    expect(outcome).toEqual({ machineId: "m-this-box", restartDeferred: false });
  });

  it("asks rather than restarting through a running session", async () => {
    const daemon = controls();
    const { seen } = mount(
      daemon,
      relayStore({ localConnected: true, localSessions: [session(), session({ sessionId: "s-2" })] }),
    );

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).not.toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(true);
  });

  // Silence is not evidence. Never having dialled the daemon looks exactly like nothing running.
  it("asks when it never asked its own daemon what was running", async () => {
    const daemon = controls();
    const { seen } = mount(daemon, relayStore());

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).not.toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(true);
  });

  // A dead session is not work in progress, so it is not a reason to interrupt the user.
  it("counts only sessions actually executing", async () => {
    const daemon = controls();
    const { seen } = mount(
      daemon,
      relayStore({ localConnected: true, localSessions: [session({ state: "dead", status: "ended" })] }),
    );

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).toHaveBeenCalled();
  });

  /*
    A stopped daemon has nothing to interrupt, and `restart` would refuse it: it is gated on
    `canOfferStop`, so it would report "this daemon was not started by this app" - wrong, and
    unactionable. A start is what brings the new binding up.
  */
  it("starts a stopped daemon rather than asking it to restart", async () => {
    const daemon = controls({ status: STOPPED });
    const { seen } = mount(daemon);

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.start).toHaveBeenCalled();
    expect(daemon.restart).not.toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(false);
  });

  /*
    Idle, and started by somebody else - `cadre up` in a terminal, say. It still gets restarted, and
    the gate that decides is idleness rather than provenance: adopt-never-kill was withdrawn (#347) on
    the grounds that the app runs as the same user with the same token as `cadre daemon restart`, so
    a click here is an order from someone entitled to give it. What a restart must not do is end
    somebody's running agent, and that is a question about sessions, not about who spawned the process.
  */
  it("restarts an idle daemon this app did not start", async () => {
    const daemon = controls({ status: running([], false) });
    const { seen } = mount(daemon, relayStore({ localConnected: true, localSessions: [] }));

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(false);
  });

  /*
    The same foreign daemon with work on it. Provenance buys nothing here either - the running session
    does: the enrolment stands, and the restart is offered rather than taken.
  */
  it("asks before interrupting a busy daemon it did not start", async () => {
    const daemon = controls({ status: running([], false) });
    const { seen } = mount(daemon, relayStore({ localConnected: true, localSessions: [session()] }));

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).not.toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(true);
    expect(seen.current?.canRestart).toBe(true);
  });

  /*
    The binding id, not `bindingWritten`. A second click on a row the roster has not caught up with
    reports `bindingWritten: false` - and so does a first click whose restart never happened. Only the
    running daemon's own list separates "already picked up" from "on disk and inert".
  */
  it("owes nothing when the running daemon already carries the new binding", async () => {
    const daemon = controls({ status: running([binding({ bindingId: "b-new", workspaceId: "ws-other" })]) });
    const { seen } = mount(daemon, relayStore({ localConnected: true, localSessions: [] }));

    await act(async () => { await seen.current!.enrol(); });

    expect(daemon.restart).not.toHaveBeenCalled();
    expect(daemon.start).not.toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(false);
  });

  it("takes the deferred restart on demand, and lets it be dismissed", async () => {
    const daemon = controls();
    const { seen } = mount(daemon, relayStore());

    await act(async () => { await seen.current!.enrol(); });
    expect(seen.current?.restartPending).toBe(true);

    act(() => seen.current!.restartNow());
    expect(daemon.restart).toHaveBeenCalled();
    expect(seen.current?.restartPending).toBe(false);

    await act(async () => { await seen.current!.enrol(); });
    act(() => seen.current!.dismissRestart());
    expect(seen.current?.restartPending).toBe(false);
  });
});
