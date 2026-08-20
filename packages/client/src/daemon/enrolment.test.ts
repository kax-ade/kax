import { describe, expect, it } from "vitest";

import type { DaemonStatus } from "../platform/localDaemon.js";
import { bindingState, sameRelay } from "./enrolment.js";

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
