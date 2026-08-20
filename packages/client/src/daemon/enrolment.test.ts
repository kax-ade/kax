import { describe, expect, it } from "vitest";

import type { DaemonStatus, MachineAdded } from "../platform/localDaemon.js";
import { bindingState, mayRestartSilently, restartOwed, sameRelay } from "./enrolment.js";

type Binding = NonNullable<NonNullable<DaemonStatus["info"]>["bindings"]>[number];

function binding(over: Partial<Binding> = {}): Binding {
  return {
    bindingId: "b-1",
    relayUrl: "https://relay.test",
    machineId: "m-1",
    ...over,
  };
}

/** A running daemon reporting exactly these bindings. `undefined` means "did not report the field". */
function running(bindings: Binding[] | undefined): DaemonStatus {
  return {
    state: "running",
    url: "http://127.0.0.1:8787",
    info: {
      pid: 1,
      port: 8787,
      stateDir: "/state",
      logFile: "/state/log",
      startedBy: "app",
      cadreVersion: "0.1.0",
      protocolVersion: "1",
      nodeVersion: "none",
      capabilities: [],
      bindings,
    },
  };
}

const ADDED: MachineAdded = {
  machineId: "m-1",
  workspaceId: "w-1",
  bindingId: "b-new",
  name: "dee-laptop",
  membership: { userId: "u-1", role: "member" },
  bindingWritten: true,
};

describe("sameRelay", () => {
  it("ignores a trailing slash, which is how the same relay gets enrolled twice", () => {
    expect(sameRelay("https://relay.test", "https://relay.test/")).toBe(true);
    expect(sameRelay("https://relay.test/", "https://relay.test")).toBe(true);
  });

  it("still distinguishes two different relays", () => {
    expect(sameRelay("https://relay.test", "https://other.test")).toBe(false);
    expect(sameRelay("http://relay.test", "https://relay.test")).toBe(false);
  });
});

describe("bindingState", () => {
  it("is unknown before the first probe answers", () => {
    expect(bindingState(null, { relayUrl: "https://relay.test" })).toBe("unknown");
  });

  it("is unknown for a running daemon too old to report its bindings", () => {
    expect(bindingState(running(undefined), { relayUrl: "https://relay.test" })).toBe("unknown");
  });

  it("is unbound for a daemon that is not running, which carries no uplink at all", () => {
    const stopped: DaemonStatus = { state: "stopped", url: "http://127.0.0.1:8787" };
    expect(bindingState(stopped, { relayUrl: "https://relay.test" })).toBe("unbound");
  });

  it("is bound when a binding names the relay, trailing slash or not", () => {
    const status = running([binding({ relayUrl: "https://relay.test/" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("bound");
  });

  it("is unbound when every binding names another relay", () => {
    const status = running([binding({ relayUrl: "https://other.test" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("unbound");
  });

  it("treats an unscoped binding as serving every workspace on its relay", () => {
    const status = running([binding({ workspaceId: undefined })]);
    expect(bindingState(status, { relayUrl: "https://relay.test", workspaceId: "w-1" }))
      .toBe("bound");
  });

  it("does not count a binding scoped to a different workspace", () => {
    const status = running([binding({ workspaceId: "w-other" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test", workspaceId: "w-1" }))
      .toBe("unbound");
  });

  it("counts any binding on the relay when the client cannot name the workspace", () => {
    const status = running([binding({ workspaceId: "w-other" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("bound");
  });
});

describe("restartOwed", () => {
  it("is true when the running daemon has not picked the new binding up", () => {
    expect(restartOwed(running([binding({ bindingId: "b-old" })]), ADDED)).toBe(true);
  });

  it("is false once the daemon's own list names it, whatever the CLI wrote", () => {
    const status = running([binding({ bindingId: "b-new" })]);
    expect(restartOwed(status, { ...ADDED, bindingWritten: false })).toBe(false);
  });

  it("is true for a daemon that reports no bindings, since nothing can confirm the uplink", () => {
    expect(restartOwed(running(undefined), ADDED)).toBe(true);
  });

  /*
    A stopped daemon carries no uplink at all, so the enrolment is inert until something boots it -
    which is the whole of the reported symptom, a machine added and never seen.
  */
  it("is owed by a daemon that is not running", () => {
    expect(restartOwed({ state: "stopped", url: "u" }, ADDED)).toBe(true);
    expect(restartOwed({ state: "failed", url: "u" }, ADDED)).toBe(true);
  });

  /*
    And owed by an unanswered probe, which is the opposite of what `bindingState` does with `null` -
    on purpose. `bindingState` is asked *before* redeeming, where guessing costs a second relay row
    for one box, so it offers nothing. This is asked *after* a redemption that already succeeded, so
    the only question left is whether anything picked the binding up - and nothing has said it did.
    `WorkspaceDialog`'s pasted-key path lands exactly here: a paste does not wait for the probe, and
    reading `null` as "nothing owed" is how it enrols in silence and never comes online.
  */
  it("is owed by a probe that has not answered, since nothing has confirmed the uplink", () => {
    expect(restartOwed(null, ADDED)).toBe(true);
  });
});

describe("mayRestartSilently", () => {
  it("starts a stopped daemon without asking, because there is nothing to interrupt", () => {
    expect(mayRestartSilently({
      localConnected: false,
      localSessionsListed: false,
      runningLocalSessions: 0,
      daemonRunning: false,
    })).toBe(true);
  });

  it("restarts silently on positive evidence that nothing is running", () => {
    expect(mayRestartSilently({
      localConnected: true,
      localSessionsListed: true,
      runningLocalSessions: 0,
      daemonRunning: true,
    })).toBe(true);
  });

  it("asks when a local session is running", () => {
    expect(mayRestartSilently({
      localConnected: true,
      localSessionsListed: true,
      runningLocalSessions: 2,
      daemonRunning: true,
    })).toBe(false);
  });

  it("asks when this window never dialled its own daemon, since zero is then not evidence", () => {
    expect(mayRestartSilently({
      localConnected: false,
      localSessionsListed: false,
      runningLocalSessions: 0,
      daemonRunning: true,
    })).toBe(false);
  });

  /*
    The window this exists for. `connectLocal` marks the context connected on the line *before* it
    sends `session.list`, so for one round trip a connected context holds an empty session map that
    means "nobody has been asked" - and a click landing there would restart the daemon through
    whatever is running on it. Connected is not answered.
  */
  it("asks while the connection is open and the roster has not come back", () => {
    expect(mayRestartSilently({
      localConnected: true,
      localSessionsListed: false,
      runningLocalSessions: 0,
      daemonRunning: true,
    })).toBe(false);
  });
});
