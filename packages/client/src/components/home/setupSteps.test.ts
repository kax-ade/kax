import { describe, expect, it } from "vitest";
import type { MachineProvider, NodeRuntimeResolutionMsg, Vendor } from "@cadre/protocol";
import {
  agentStatus,
  agentStatuses,
  agentToOffer,
  agentsToWarnAbout,
  isSetUp,
  setupSteps,
  type SetupInput,
} from "./setupSteps.js";

/** A provider row whose reference names an account — what "signed in" looks like on the wire. */
function signedIn(vendor: Vendor): MachineProvider {
  return {
    vendor,
    mode: "cli",
    profiles: [],
    reference: { entries: [{ key: "account.email", value: "someone@example.test" }] },
  } as unknown as MachineProvider;
}

/** The same row after a sign-out: the daemon looked at the file and found nothing in it. */
function signedOut(vendor: Vendor): MachineProvider {
  return { vendor, mode: "cli", profiles: [], reference: { entries: [] } } as unknown as MachineProvider;
}

/** A Node the daemon resolved: what a machine that can run the Claude host reports. */
const NODE_OK: NodeRuntimeResolutionMsg = {
  node: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  configured: null,
  system: { path: "/usr/local/bin/node", version: "22.12.0", source: "system" },
  systemError: null,
  managed: null,
  managedVersion: "22.12.0",
  minimumMajor: 22,
};

/** No acceptable Node anywhere: the daemon answered, and the answer is "nothing runs". */
const NODE_NONE: NodeRuntimeResolutionMsg = {
  ...NODE_OK,
  node: null,
  system: null,
  systemError: "node was not found on PATH",
};

const READY: SetupInput = {
  connected: true,
  machine: { capabilities: ["claude", "codex"] },
  providers: [signedIn("claude")],
  projectCount: 1,
  node: NODE_OK,
};

/** Just the states, in order — what every case below is really asserting. */
function states(input: SetupInput): string[] {
  return setupSteps(input).map((step) => `${step.id}:${step.state}`);
}

describe("setupSteps", () => {
  it("offers exactly one step in every reachable combination", () => {
    const machines: SetupInput["machine"][] = [
      undefined,
      { capabilities: [] },
      { capabilities: ["claude"] },
      { capabilities: [], unavailable: [{ vendor: "claude", reason: "not found" }] },
    ];
    const providerSets: SetupInput["providers"][] = [undefined, [], [signedOut("claude")], [signedIn("claude")]];

    for (const connected of [true, false]) {
      for (const machine of machines) {
        for (const providers of providerSets) {
          for (const projectCount of [0, 3]) {
            for (const node of [undefined, NODE_NONE, NODE_OK]) {
              const steps = setupSteps({ connected, machine, providers, projectCount, node });
              const ready = steps.filter((step) => step.state === "ready");
              expect(ready.length, JSON.stringify({ connected, machine, providers, projectCount, node })).toBeLessThanOrEqual(1);
            }
          }
        }
      }
    }
  });

  /**
   * The engine step reads the **connection**, not the local process probe.
   *
   * A browser can dial `ws://127.0.0.1:7878` and drive a real daemon over it while having no host to
   * run `cadre daemon status` on. A step derived from the probe therefore parked a healthy web
   * client on "the engine is not running" for ever — and with no Start button either, since the
   * renderer withholds one where there is nothing to start with. Raised by an independent review.
   */
  it("counts a connected workspace's engine as up, whatever a local probe could say", () => {
    expect(setupSteps({ ...READY, connected: true })[0]).toEqual({ id: "engine", state: "done" });
    expect(setupSteps({ ...READY, connected: false })[0]).toEqual({ id: "engine", state: "ready" });
  });

  it("offers the first outstanding step and not a later one", () => {
    /*
      Nothing is set up. Only the engine may offer a control: signing an agent in needs a daemon to
      ask, and adding a folder needs one to register it, so a page that offered either here would be
      offering an action that cannot be carried out.

      Note what is *not* asserted — that a later step goes `waiting` merely because an earlier one is
      outstanding. A satisfied step stays `done`; see the folder case below.
    */
    expect(states({ connected: false, machine: undefined, providers: undefined, projectCount: 0, node: undefined })).toEqual([
      "engine:ready",
      "node:waiting",
      "agent:waiting",
      "folder:waiting",
    ]);
  });

  /**
   * **Node comes before the agent**, because the agent step's own test turn is a Claude spawn and the
   * Claude driver refuses one with no Node. A signed-in Claude on a machine with no Node is a machine
   * that cannot start a Claude chat, and the page has to say Node first.
   */
  it("offers Node before the agent, and holds the agent behind it", () => {
    expect(states({ ...READY, providers: [signedOut("claude")], node: NODE_NONE })).toEqual([
      "engine:done",
      "node:ready",
      "agent:waiting",
      "folder:done",
    ]);
    // A signed-in agent stays `done` behind it — the folder rule above, applied one step earlier.
    expect(states({ ...READY, node: NODE_NONE })[2]).toBe("agent:done");
  });

  /**
   * An unanswered read is not a working runtime. `undefined` is "not asked yet", and counting it as
   * done would let the page reach the hub on a machine whose Node nobody has checked.
   */
  it("does not count an unanswered Node read as done", () => {
    expect(states({ ...READY, node: undefined })[1]).toBe("node:ready");
  });

  /**
   * A configured path that does not run leaves `node` null even though *something* is configured —
   * the daemon falls back, finds nothing, and says why. That is a machine a spawn refuses on.
   */
  it("judges Node on what would run, not on what is configured", () => {
    const broken: NodeRuntimeResolutionMsg = {
      ...NODE_NONE,
      configured: { path: "/opt/node/bin/node", version: null, error: "exited with status 127" },
    };
    expect(states({ ...READY, node: broken })[1]).toBe("node:ready");
    // A downloaded runtime counts exactly like a system one.
    const managed: NodeRuntimeResolutionMsg = {
      ...NODE_NONE,
      node: { path: "/state/node/bin/node", version: "22.12.0", source: "managed" },
      managed: { path: "/state/node/bin/node", version: "22.12.0", source: "managed" },
    };
    expect(states({ ...READY, node: managed })[1]).toBe("node:done");
  });

  it("keeps a folder that is registered marked done while an agent is outstanding", () => {
    /*
      The chaining trap. Deriving the folder step from the agent step would report `folder:ready`
      here and send somebody to add a folder they already have. The step is `done` and the *agent*
      is the one offered.
    */
    expect(states({ ...READY, providers: [signedOut("claude")] })).toEqual([
      "engine:done",
      "node:done",
      "agent:ready",
      "folder:done",
    ]);
  });

  it("is set up only when all four pass", () => {
    expect(isSetUp(setupSteps(READY))).toBe(true);
    expect(isSetUp(setupSteps({ ...READY, node: NODE_NONE }))).toBe(false);
    expect(isSetUp(setupSteps({ ...READY, projectCount: 0 }))).toBe(false);
    expect(isSetUp(setupSteps({ ...READY, providers: [] }))).toBe(false);
    expect(isSetUp(setupSteps({ ...READY, connected: false }))).toBe(false);
  });

  it("counts one working agent as enough", () => {
    // Codex absent must not hold up a machine whose claude is ready: the step is "can this machine
    // run an agent", not "can it run all of them".
    const steps = setupSteps({
      ...READY,
      machine: { capabilities: ["claude"], unavailable: [{ vendor: "codex", reason: "not found" }] },
    });
    expect(steps).toEqual([
      { id: "engine", state: "done" },
      { id: "node", state: "done" },
      { id: "agent", state: "done" },
      { id: "folder", state: "done" },
    ]);
  });
});

describe("agentStatus", () => {
  it("separates a vendor that is not installed from one that is not signed in", () => {
    /*
      The two failures this page exists to tell apart. They present identically — no chat can be
      started — and the actions are unrelated: one opens an install page, the other opens a
      terminal on the vendor's own login flow.
    */
    const machine = {
      capabilities: ["claude"] as Vendor[],
      unavailable: [{ vendor: "codex" as Vendor, reason: "codex: not found on PATH" }],
    };
    expect(agentStatus("codex", machine, [])).toEqual({
      vendor: "codex",
      state: "missing",
      reason: "codex: not found on PATH",
    });
    expect(agentStatus("claude", machine, [signedOut("claude")])).toEqual({
      vendor: "claude",
      state: "no-credential",
    });
  });

  it("carries the daemon's own sentence rather than composing one", () => {
    const reason = "CADRE_CLAUDE_PATH points at C:/nope/claude.exe, which is not executable";
    const status = agentStatus("claude", { capabilities: [], unavailable: [{ vendor: "claude", reason }] }, []);
    expect(status.reason).toBe(reason);
  });

  it("says nothing about a machine that has not answered", () => {
    // No roster row and no provider read: three rows of "not signed in" here would be an accusation
    // built out of silence.
    for (const status of agentStatuses(undefined, undefined)) {
      expect(status.state).toBe("unknown");
    }
    // The row landed, the provider read has not. Still unknown — a vendor is not signed out until
    // the machine has been asked.
    expect(agentStatus("claude", { capabilities: ["claude"] }, undefined).state).toBe("unknown");
  });

  it("reads an empty reference as signed out and a filled one as signed in", () => {
    expect(agentStatus("claude", { capabilities: ["claude"] }, [signedIn("claude")]).state).toBe("configured");
    expect(agentStatus("claude", { capabilities: ["claude"] }, [signedOut("claude")]).state).toBe("no-credential");
    // A daemon that reports no reference at all for a vendor it can launch: read as signed out, so
    // the offer is made. See `hasCredential` on why that asymmetry is the safe one.
    expect(agentStatus("claude", { capabilities: ["claude"] }, [{ vendor: "claude", mode: "cli", profiles: [] } as unknown as MachineProvider]).state)
      .toBe("no-credential");
  });

  /**
   * The probe's whole contribution: *configured* and *working* are two claims, and only the second
   * is evidence.
   */
  it("separates a vendor that is configured from one a real turn has proved", () => {
    const withProbe = (probe: MachineProvider["probe"]): MachineProvider[] => [
      { ...signedIn("claude"), ...(probe === undefined ? {} : { probe }) },
    ];
    const state = (probe: MachineProvider["probe"]) =>
      agentStatus("claude", { capabilities: ["claude"] }, withProbe(probe)).state;

    expect(state({ state: "pass", route: "cli" })).toBe("verified");
    expect(state({ state: "fail", route: "cli", error: "401" })).toBe("broken");
    // Asked-but-unanswered and never-asked are both *configured* here, deliberately: this page does
    // not gate on the verdict, so a pending probe must not make a signed-in vendor look worse than
    // it did before the feature existed.
    expect(state({ state: "unprobed", route: "cli" })).toBe("configured");
    expect(state({ state: "probing", route: "cli" })).toBe("configured");
    expect(state(undefined)).toBe("configured");
  });

  it("carries the vendor's own error for a failed turn, never a sentence of ours", () => {
    const reason = "Invalid bearer token";
    const status = agentStatus("claude", { capabilities: ["claude"] }, [
      { ...signedIn("claude"), probe: { state: "fail", route: "profile", error: reason } },
    ]);
    expect(status.reason).toBe(reason);
  });

  /**
   * Gemini is the one vendor a probe can say something new about: `READS_A_REFERENCE` is false for
   * it, so before this there was no evidence about it anywhere — only launchability.
   */
  it("lets a probe answer for the vendor no reference can", () => {
    const gemini = (probe: MachineProvider["probe"]): MachineProvider[] => [
      { vendor: "gemini", mode: "cli", profiles: [], ...(probe === undefined ? {} : { probe }) },
    ];
    const state = (probe: MachineProvider["probe"]) =>
      agentStatus("gemini", { capabilities: ["gemini"] }, gemini(probe)).state;
    expect(state({ state: "pass", route: "cli" })).toBe("verified");
    expect(state({ state: "fail", route: "cli", error: "no API key" })).toBe("broken");
    expect(state(undefined)).toBe("configured");
  });

  /**
   * §D6, and the reason it is worth a test of its own: the temptation is to make `verified` the bar
   * once it exists. It is not — a failed probe warns and disables the picker entry, and gates
   * nothing here.
   */
  it("does not let a failed probe block setup", () => {
    const steps = setupSteps({
      connected: true,
      machine: { capabilities: ["claude"] },
      providers: [{ ...signedIn("claude"), probe: { state: "fail", route: "cli", error: "401" } }],
      projectCount: 1,
      node: NODE_OK,
    });
    expect(isSetUp(steps)).toBe(true);
  });

  it("warns about a broken vendor, and about a machine with nothing configured at all", () => {
    const broken = agentStatuses({ capabilities: ["claude"] }, [
      { ...signedIn("claude"), probe: { state: "fail", route: "cli", error: "401" } },
    ]);
    expect(agentsToWarnAbout(broken).broken.map((agent) => agent.vendor)).toEqual(["claude"]);
    // Configured, so this is not the "nothing is set up" case even though it is broken.
    expect(agentsToWarnAbout(broken).noneConfigured).toBe(false);

    const none = agentStatuses({ capabilities: ["claude"] }, [signedOut("claude")]);
    expect(agentsToWarnAbout(none)).toEqual({ broken: [], noneConfigured: true });

    // A working Claude does not silence a broken Codex: the reader who picks Codex tomorrow is who
    // this warning is for.
    const mixed = agentStatuses({ capabilities: ["claude", "codex"] }, [
      { ...signedIn("claude"), probe: { state: "pass", route: "cli" } },
      { ...signedIn("codex"), probe: { state: "fail", route: "cli", error: "expired" } },
    ]);
    expect(agentsToWarnAbout(mixed).broken.map((agent) => agent.vendor)).toEqual(["codex"]);
    expect(agentsToWarnAbout(mixed).noneConfigured).toBe(false);

    // And an uninstalled vendor is an absence rather than a fault — the setup step offers to install
    // it, and a banner about every vendor somebody chose not to have would be permanent noise.
    const absent = agentStatuses(
      { capabilities: ["claude"], unavailable: [{ vendor: "codex", reason: "not found" }] },
      [{ ...signedIn("claude"), probe: { state: "pass", route: "cli" } }],
    );
    expect(agentsToWarnAbout(absent)).toEqual({ broken: [], noneConfigured: false });
  });

  it("recommends signing in over installing, whatever the list order", () => {
    /*
      Caught in the first screenshot of the page: Claude signed out and Codex absent rendered
      "Copy" beside "Install Codex" — two primary buttons under one heading, which is the fork in
      the road the one-action rule exists to remove.

      Which one wins is a recommendation rather than a tie-break. Signing in is one command against
      an install, and the step's question is "can this machine run *an* agent" rather than "which
      agent do you prefer".
    */
    const machine = {
      capabilities: ["codex"] as Vendor[],
      unavailable: [{ vendor: "claude" as Vendor, reason: "not found" }],
    };
    expect(agentToOffer(agentStatuses(machine, [signedOut("codex")]))?.vendor).toBe("codex");
  });

  it("falls back to an install when nothing is merely signed out", () => {
    const machine = {
      capabilities: [] as Vendor[],
      unavailable: [
        { vendor: "codex" as Vendor, reason: "not found" },
        { vendor: "claude" as Vendor, reason: "not found" },
      ],
    };
    // Two absent vendors: `SETUP_VENDORS` order decides, so the answer does not depend on which row
    // the daemon happened to report first.
    expect(agentToOffer(agentStatuses(machine, []))?.vendor).toBe("claude");
  });

  /**
   * The dead end an independent review found: a machine whose only agent is Gemini could never
   * finish setup.
   *
   * CADRE reads no gemini configuration at all, so `reference` is absent there **permanently** —
   * running the offered command cannot change what the next read finds. Classified as
   * `no-credential`, that machine's agent step stayed outstanding for ever, the hub never appeared,
   * and the provider poll ran for the life of the page.
   */
  it("judges a vendor CADRE reads nothing for on launchability alone", () => {
    expect(agentStatus("gemini", { capabilities: ["gemini"] }, []).state).toBe("configured");
    // And without waiting for a read that could not speak to it either way.
    expect(agentStatus("gemini", { capabilities: ["gemini"] }, undefined).state).toBe("configured");
    // Still `missing` when the daemon says it cannot launch it — launchability is the whole test.
    expect(agentStatus("gemini", { capabilities: [], unavailable: [{ vendor: "gemini", reason: "not found" }] }, []).state)
      .toBe("missing");
    // So a gemini-only machine is set up, rather than stuck.
    expect(isSetUp(setupSteps({ connected: true, machine: { capabilities: ["gemini"] }, providers: [], projectCount: 1, node: NODE_OK })))
      .toBe(true);
  });

  it("offers nothing when every agent is ready or unknown", () => {
    expect(agentToOffer(agentStatuses({ capabilities: ["claude"] }, [signedIn("claude")]))).toBeUndefined();
    expect(agentToOffer(agentStatuses(undefined, undefined))).toBeUndefined();
  });

  it("lists every vendor in a fixed order so the rows do not reshuffle", () => {
    expect(agentStatuses({ capabilities: ["codex"] }, []).map((agent) => agent.vendor)).toEqual([
      "claude",
      "codex",
      "gemini",
    ]);
  });
});
