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

/**
 * A daemon that is not running, with whatever `~/.cadre/bindings/` holds.
 *
 * `undefined` means a CLI too old to report the directory at all, which is the only case the old
 * "stopped implies unbound" rule still governs.
 */
function stopped(configuredBindings: Binding[] | undefined): DaemonStatus {
  return {
    state: "stopped",
    url: "http://127.0.0.1:8787",
    ...(configuredBindings === undefined ? {} : { configuredBindings }),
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

  it("is unbound for a daemon that is not running and reports no binding directory", () => {
    expect(bindingState(stopped(undefined), { relayUrl: "https://relay.test" })).toBe("unbound");
  });

  /**
   * The defect this pair exists for: a **stopped** daemon has not forgotten what it is enrolled as.
   *
   * `state !== "running"` used to answer this on its own, so a box whose binding was sitting in
   * `~/.cadre/bindings/` read as "never enrolled" the moment its daemon was down. The app then drew
   * an enrolment offer for a machine already on the relay -- and redeeming it mints a *second*
   * machine row for one box, which nothing can delete. Liveness is not identity, and only the
   * directory answers identity.
   */
  it("is bound for a stopped daemon whose binding directory already serves the target", () => {
    const status = stopped([binding({ relayUrl: "https://relay.test", machineId: "m-enrolled" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("bound");
  });

  it("is still unbound for a stopped daemon whose bindings all name another relay", () => {
    const status = stopped([binding({ relayUrl: "https://other.test" })]);
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("unbound");
  });

  /**
   * The directory outranks the live uplink set, which is what makes the offer retract promptly.
   * `info.bindings` is recomputed from the uplinks the process is *carrying*, so a binding written a
   * moment ago is on disk before any uplink exists for it -- and reading liveness there would keep
   * offering an enrolment that has already happened.
   */
  /**
   * The mirror image, and the one an independent review caught: an *empty* directory beside a live
   * uplink that plainly serves the target must not read as "never enrolled".
   *
   * The two can disagree about where they are reading — a daemon started under a different
   * `CADRE_CONFIG_DIR` than this CLI resolves — and in the window between removing a binding file and
   * the daemon reconciling it. A binding either names is evidence; neither naming one is only the
   * absence of evidence, and the cost of confusing the two is the machine row nothing can delete.
   */
  it("is bound when only the live uplink set names the target, even with an empty directory", () => {
    const status: DaemonStatus = {
      ...running([binding({ relayUrl: "https://relay.test" })]),
      configuredBindings: [],
    };
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("bound");
  });

  it("prefers the binding directory over a live uplink set that has not caught up", () => {
    const status: DaemonStatus = {
      ...running([]),
      configuredBindings: [binding({ relayUrl: "https://relay.test" })],
    };
    expect(bindingState(status, { relayUrl: "https://relay.test" })).toBe("bound");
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
