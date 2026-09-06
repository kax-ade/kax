import { describe, expect, it } from "vitest";
import type { MachineProvider, Vendor } from "@cadre/protocol";
import {
  agentStatus,
  agentStatuses,
  agentToOffer,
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

const READY: SetupInput = {
  connected: true,
  machine: { capabilities: ["claude", "codex"] },
  providers: [signedIn("claude")],
  projectCount: 1,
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
            const steps = setupSteps({ connected, machine, providers, projectCount });
            const ready = steps.filter((step) => step.state === "ready");
            expect(ready.length, JSON.stringify({ connected, machine, providers, projectCount })).toBeLessThanOrEqual(1);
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
    expect(states({ connected: false, machine: undefined, providers: undefined, projectCount: 0 })).toEqual([
      "engine:ready",
      "agent:waiting",
      "folder:waiting",
    ]);
  });

  it("keeps a folder that is registered marked done while an agent is outstanding", () => {
    /*
      The chaining trap. Deriving the folder step from the agent step would report `folder:ready`
      here and send somebody to add a folder they already have. The step is `done` and the *agent*
      is the one offered.
    */
    expect(states({ ...READY, providers: [signedOut("claude")] })).toEqual([
      "engine:done",
      "agent:ready",
      "folder:done",
    ]);
  });

  it("is set up only when all three pass", () => {
    expect(isSetUp(setupSteps(READY))).toBe(true);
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
    expect(agentStatus("claude", { capabilities: ["claude"] }, [signedIn("claude")]).state).toBe("ready");
    expect(agentStatus("claude", { capabilities: ["claude"] }, [signedOut("claude")]).state).toBe("no-credential");
    // A daemon that reports no reference at all for a vendor it can launch: read as signed out, so
    // the offer is made. See `hasCredential` on why that asymmetry is the safe one.
    expect(agentStatus("claude", { capabilities: ["claude"] }, [{ vendor: "claude", mode: "cli", profiles: [] } as unknown as MachineProvider]).state)
      .toBe("no-credential");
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
    expect(agentStatus("gemini", { capabilities: ["gemini"] }, []).state).toBe("ready");
    // And without waiting for a read that could not speak to it either way.
    expect(agentStatus("gemini", { capabilities: ["gemini"] }, undefined).state).toBe("ready");
    // Still `missing` when the daemon says it cannot launch it — launchability is the whole test.
    expect(agentStatus("gemini", { capabilities: [], unavailable: [{ vendor: "gemini", reason: "not found" }] }, []).state)
      .toBe("missing");
    // So a gemini-only machine is set up, rather than stuck.
    expect(isSetUp(setupSteps({ connected: true, machine: { capabilities: ["gemini"] }, providers: [], projectCount: 1 })))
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
