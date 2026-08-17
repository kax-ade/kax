import { PTY_GATED } from "../test-support/pty-gate.js";
/**
 * The spawn-time interface choice: `SpawnArgs.mode` reaching the wire, and the costs it commits to.
 *
 * Two things are under test and they are different in kind. The first is arithmetic - which `args` a
 * given (vendor, choice) produces - and it is where the actual bug lived: every spawn surface
 * sent `args` with no `mode`, so every session was born `sdk` with no terminal. The second is the
 * **copy**, asserted deliberately rather than as decoration: §8.1's costs are the ones a user cannot
 * discover afterwards, and the strongest of them (no `permission_request` event exists in `pty` mode,
 * so remote approval routing is inert rather than degraded) is a fact this control is the only place
 * to learn. A test that let that sentence be deleted would let the feature ship dishonestly.
 *
 * No `@testing-library/jest-dom` in this package, so the assertions read attributes and DOM properties
 * directly rather than through `toBeDisabled` / `toHaveAttribute`.
 */
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { MachineCapability, Vendor } from "@cadre/protocol";
import {
  SpawnModeChoice,
  effectiveSpawnInterface,
  machineSupportsTerminal,
  spawnModeArgs,
  terminalAvailability,
  vendorAvailability,
  type MachineAdvertisement,
  type SpawnInterface,
} from "./SpawnModeChoice.js";

/**
 * A machine that can launch every vendor it advertises - the ordinary case, and the one the
 * `adapters`-only assertions below are about.
 *
 * Spelled out rather than defaulted, because `capabilities` is exactly the field these tests exist
 * to pin: a machine that lists `claude` there and offers no `claude/pty` pair has a `node-pty`
 * problem, and one that does not list it has no Claude Code at all. Same `adapters`, opposite
 * diagnosis.
 */
function healthy(adapters?: MachineCapability[]): MachineAdvertisement {
  return { capabilities: ["claude", "codex"], ...(adapters === undefined ? {} : { adapters }) };
}

function radio(name: string): HTMLButtonElement {
  return screen.getByRole("radio", { name }) as HTMLButtonElement;
}

function checked(name: string): string | null {
  return radio(name).getAttribute("aria-checked");
}

function costs(): string {
  return screen.getByRole("list", { name: "terminal mode costs" }).textContent ?? "";
}

describe("spawnModeArgs", () => {
  it("sends no mode at all for a chat session", () => {
    // Not `{ mode: "sdk" }`: an empty object is what every spawn sent before this control existed, and
    // it is the branch the daemon resolves by vendor rather than through `resolveForMode`.
    expect(spawnModeArgs("claude", "chat", undefined)).toEqual({});
  });

  it.skipIf(PTY_GATED)("sends the mode and no size for a terminal session", () => {
    // No `cols`/`rows`: the terminal fits itself to the pane it opens in, so a size chosen here
    // would be a guess about a rectangle that does not exist yet.
    expect(spawnModeArgs("claude", "terminal", undefined)).toEqual({ mode: "pty" });
  });

  it.skipIf(PTY_GATED)("falls back to chat for a vendor with no pty adapter, so the daemon is never asked to refuse", () => {
    // §5.3: `codex` cannot be pinned to a session id before its first byte, so there is no codex PTY
    // adapter. Sending `mode: "pty"` anyway would earn an error banner instead of a session.
    expect(spawnModeArgs("codex", "terminal", undefined)).toEqual({});
    expect(effectiveSpawnInterface("codex", "terminal", undefined)).toBe("chat");
    expect(effectiveSpawnInterface("claude", "terminal", undefined)).toBe("terminal");
    expect(machineSupportsTerminal(undefined, "codex")).toBe(false);
    expect(machineSupportsTerminal(undefined, "claude")).toBe(true);
  });

  /**
   * The machine now answers, and the three states of that answer are not two.
   *
   * `adapters` is optional on the wire in all three messages that carry it, and the distinction
   * between "said nothing" and "said none" is the whole compatibility contract (protocol's
   * `MachineCapability`). Collapsing them - reading absent as an empty list - would take the terminal
   * away from every daemon that predates the field, which is the regression this pins.
   */
  it.skipIf(PTY_GATED)("prefers what the machine advertised, and treats absent as unknown rather than as none", () => {
    const withPty: MachineCapability[] = [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }];
    const sdkOnly: MachineCapability[] = [{ vendor: "claude", mode: "sdk" }, { vendor: "codex", mode: "sdk" }];

    // Advertised and present: offered.
    expect(machineSupportsTerminal(healthy(withPty), "claude")).toBe(true);
    expect(spawnModeArgs("claude", "terminal", healthy(withPty))).toEqual({ mode: "pty" });

    // Advertised and absent from the list: refused, and blamed on the machine rather than the vendor -
    // `claude` does have a PTY adapter, this install did not register one.
    expect(machineSupportsTerminal(healthy(sdkOnly), "claude")).toBe(false);
    expect(terminalAvailability(healthy(sdkOnly), "claude")).toEqual({ supported: false, reason: "no-pty-adapter" });
    expect(spawnModeArgs("claude", "terminal", healthy(sdkOnly))).toEqual({});

    // Advertised as empty is a statement, not a silence: nothing is offered.
    expect(machineSupportsTerminal(healthy([]), "claude")).toBe(false);

    // Not advertised at all: fall back to the vendor constant, exactly as before the field existed.
    expect(machineSupportsTerminal(healthy(), "claude")).toBe(true);
    expect(terminalAvailability(healthy(), "claude")).toEqual({ supported: true });
    expect(machineSupportsTerminal(undefined, "claude")).toBe(true);
    expect(terminalAvailability(undefined, "claude")).toEqual({ supported: true });

    // A vendor with no PTY adapter anywhere is the vendor's fault however the machine answers.
    expect(terminalAvailability(healthy(sdkOnly), "codex")).toEqual({ supported: false, reason: "vendor" });
    expect(terminalAvailability(undefined, "codex")).toEqual({ supported: false, reason: "vendor" });
  });

  /**
   * **The third reason, which the two-reason split told as the second one.**
   *
   * Availability is probed now: a daemon advertises a vendor in `capabilities` only when it resolved
   * an executable for it, and it drops that vendor's `(vendor, mode)` pairs with it. So a machine
   * with no Claude Code produces *exactly* the advertisement a machine whose `node-pty` failed to
   * load produces - `adapters` without `claude/pty` - and a reader told the second story goes
   * hunting a native module for a CLI they never installed.
   *
   * `capabilities` is what separates them, and it is on the wire in both directions (`daemon.info`
   * locally, `uplink.hello` -> `MachineInfo` over a relay), so this is a distinction the client can
   * draw about *any* machine rather than only the one it is sitting at.
   */
  it.skipIf(PTY_GATED)("tells a machine with no CLI apart from a machine with no pty adapter", () => {
    const sdkOnly: MachineCapability[] = [{ vendor: "claude", mode: "sdk" }, { vendor: "codex", mode: "sdk" }];
    // The same `adapters` in both, and the same missing `claude/pty` pair.
    const noPty = { capabilities: ["claude", "codex"] as const, adapters: sdkOnly };
    const noCli = { capabilities: ["codex"] as const, adapters: [{ vendor: "codex", mode: "sdk" } as const] };

    expect(terminalAvailability(noPty, "claude")).toEqual({ supported: false, reason: "no-pty-adapter" });
    expect(terminalAvailability(noCli, "claude")).toEqual({ supported: false, reason: "cli-missing" });
    /*
      Both are still refusals, so neither sends `mode: "pty"` to a daemon that would fail on it.
      **Not the discriminating assertion** - the adapters-only implementation returned `{}` here too,
      and saying so is the point: this line guards the args against a *regression* while the two
      above it are what pin the split. Keeping it unlabelled would leave a reader thinking the
      diagnosis was covered by an assertion that cannot see it.
    */
    expect(spawnModeArgs("claude", "terminal", noCli)).toEqual({});
  });

  /**
   * ...and when the daemon said *why*, that sentence is carried rather than paraphrased.
   *
   * `daemon.info.result.unavailable` is the resolver's own message - it names the executable it
   * looked for and the two fixes (install it, or set the path variable) - and it is the one thing
   * here that no client can reconstruct, because only the daemon performed the search.
   */
  it.skipIf(PTY_GATED)("carries the daemon's own reason for a missing CLI, when the daemon sent one", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH.";
    const local: MachineAdvertisement = {
      capabilities: ["codex"],
      adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    };

    expect(terminalAvailability(local, "claude")).toEqual({ supported: false, reason: "cli-missing", detail: said });
    // A vendor listed as unavailable that has no PTY adapter anywhere is still the vendor's answer:
    // "install codex and you get a terminal" is a promise this build cannot keep.
    expect(terminalAvailability(
      { capabilities: ["claude"], adapters: [{ vendor: "claude", mode: "pty" }], unavailable: [{ vendor: "codex", reason: said }] },
      "codex",
    )).toEqual({ supported: false, reason: "vendor" });
  });

  /**
   * **A machine that can run nothing sends no `adapters` at all**, and that shape is a trap.
   *
   * The daemon omits the field when the list is empty - deliberately, because "an empty list is the
   * absence of an advertisement, not an advertisement of absence" for every peer that predates it.
   * So the machine an issue about missing CLIs is most likely to be about (a fresh box with neither
   * installed) arrives looking exactly like an ancient daemon, and the compatibility fallback
   * cheerfully offered it a terminal. `unavailable` is not silence: it names the vendor.
   */
  it.skipIf(PTY_GATED)("does not offer a terminal to a machine that named this vendor as unlaunchable", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe).";
    const nothingRuns: MachineAdvertisement = {
      capabilities: [],
      unavailable: [{ vendor: "claude", reason: said }, { vendor: "codex", reason: "Codex CLI was not found on PATH." }],
    };

    expect(terminalAvailability(nothingRuns, "claude")).toEqual({ supported: false, reason: "cli-missing", detail: said });
    expect(spawnModeArgs("claude", "terminal", nothingRuns)).toEqual({});
    // The silence it is *not*: a daemon that says nothing at all still gets the old benefit of the
    // doubt, because absent `adapters` has meant "not advertised" since the field shipped.
    expect(terminalAvailability({ capabilities: [] }, "claude")).toEqual({ supported: true });
  });
});

/**
 * **Can this machine run this vendor at all** - the broader question the terminal split was answering
 * a slice of, and the one the Spawn button never asked.
 *
 * `terminalAvailability` has told a `cli-missing` machine apart from a `no-pty-adapter` one since
 * #49, which is how the dialog came to disable the Terminal radio, print the daemon's own sentence
 * about an uninstalled CLI, and then offer a live Spawn button underneath it. The refusal is not
 * about terminals: a machine with no Claude Code refuses an `sdk` binding exactly as readily.
 *
 * Split out of the terminal function rather than duplicated beside it, because the two are wired to
 * different controls on the same dialog - the note and the button - and any divergence renders as a
 * paragraph explaining a refusal next to a button willing to send it.
 */
describe("vendorAvailability", () => {
  const said = "Claude Code was not found on PATH (looked for claude.exe). Set CADRE_CLAUDE_PATH.";

  it("refuses only on a statement, and treats every shape of silence as a yes", () => {
    // Named outright, with the resolver's own words - the local daemon's answer.
    expect(vendorAvailability(
      { capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }], unavailable: [{ vendor: "claude", reason: said }] },
      "claude",
    )).toEqual({ available: false, detail: said });

    // Enumerated and left out, with no reason carried - the relay answer, since `VendorUnavailable`
    // is `daemon.info` only. Still a refusal: `capabilities` and `unavailable` are disjoint halves
    // of one advertisement, so a vendor missing from a non-empty list is one the machine cannot run.
    expect(vendorAvailability(
      { capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }] },
      "claude",
    )).toEqual({ available: false });

    // Listed: runs here, whatever else is missing. (`node-pty` is a terminal question, not this one.)
    expect(vendorAvailability({ capabilities: ["claude", "codex"], adapters: [{ vendor: "claude", mode: "sdk" }] }, "claude"))
      .toEqual({ available: true });

    /*
      The three silences, and the reason this function cannot simply read `capabilities`. `[]` is
      what a machine that runs nothing sends, *and* what `MachineInfo` defaults the field to for a
      daemon older than the probe, *and* what the local roster row carries between `connectLocal`
      seeding it and `daemon.info.result` arriving. Refusing on `[]` would put a dead Spawn button in
      front of every healthy install for that window, with no sentence that could honestly explain
      it - a worse failure than the refusal it would be preventing.
    */
    expect(vendorAvailability({ capabilities: [] }, "claude")).toEqual({ available: true });
    expect(vendorAvailability(undefined, "claude")).toEqual({ available: true });
    // ...and the one `[]` that *is* a claim: a daemon that advertised `(vendor, mode)` pairs has
    // spoken, so its empty `capabilities` is an answer rather than an absence of one.
    expect(vendorAvailability({ capabilities: [], adapters: [] }, "claude")).toEqual({ available: false });
  });

  /**
   * **The machine this gate deliberately lets through**, asserted so that it is a decision on the
   * record rather than a case nobody thought of.
   *
   * A current daemon across a relay with neither CLI installed sends `capabilities: []`, no
   * `adapters` (the daemon omits an empty list) and no `unavailable` (it does not cross a relay) -
   * byte-identical to a daemon older than the probe. Spawn stays live and the refusal arrives from
   * the daemon, exactly as it did before this gate existed.
   *
   * The alternative is worse and is why this is not "fixed": the same reading would kill the button
   * on every healthy local install for the window between `connectLocal` and `daemon.info.result`,
   * and on every daemon that predates the field, with no sentence that could honestly explain
   * either. Closing it takes a field that separates "said nothing" from "runs nothing" off-machine,
   * which is a protocol change.
   */
  it("lets through the one machine the wire cannot distinguish from an old daemon", () => {
    const remoteWithNothing: MachineAdvertisement = { capabilities: [] };
    expect(vendorAvailability(remoteWithNothing, "claude")).toEqual({ available: true });
    expect(vendorAvailability(remoteWithNothing, "codex")).toEqual({ available: true });
  });

  /**
   * A machine whose two advertisement fields contradict each other, and the field that wins.
   *
   * `{ capabilities: [], adapters: [claude/pty] }` is a pair advertised for a vendor the machine did
   * not list as runnable. No daemon produces it - the probe that drops a vendor from `capabilities`
   * drops its pairs in the same pass - but nothing on the wire forbids it, and the two surfaces read
   * different fields: the Spawn gate reads `capabilities`, the Terminal option reads `adapters`.
   * Answered independently, the dialog offers a Terminal option above a sentence saying the machine
   * cannot run the vendor at all.
   *
   * `capabilities` wins, because it is the field documented as "can **actually** launch" and it is
   * the one the button is gated on. Found by review rather than by use.
   */
  it.skipIf(PTY_GATED)("resolves a machine that advertises a pair for a vendor it says it cannot run", () => {
    const contradictory: MachineAdvertisement = { capabilities: [], adapters: [{ vendor: "claude", mode: "pty" }] };
    expect(vendorAvailability(contradictory, "claude")).toEqual({ available: false });
    expect(terminalAvailability(contradictory, "claude")).toEqual({ supported: false, reason: "cli-missing" });
    // ...and the precedence that is *not* disturbed by it: a machine that advertises a `codex/pty`
    // pair still beats the client's constant, which is the whole reason `adapters` outranks the
    // table at all.
    expect(terminalAvailability({ capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "pty" }] }, "codex"))
      .toEqual({ supported: true });
  });

  /**
   * The two functions read one set of fields once, so the note and the button cannot disagree.
   *
   * Every `cli-missing` is an unavailable vendor and every unavailable *terminal-capable* vendor is a
   * `cli-missing` - stated as an assertion rather than as a comment, because the failure mode is
   * silent: two independent readings of `capabilities`/`unavailable` drift apart in one edge case
   * and the dialog renders "this machine cannot run Claude" above a button that spawns Claude.
   */
  it.skipIf(PTY_GATED)("agrees with the terminal split about which machines cannot run the vendor", () => {
    const machines: MachineAdvertisement[] = [
      { capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }], unavailable: [{ vendor: "claude", reason: said }] },
      { capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }] },
      { capabilities: [], unavailable: [{ vendor: "claude", reason: said }] },
      { capabilities: [], adapters: [] },
      { capabilities: [] },
      // The contradictory shape review found: a pair advertised for a vendor `capabilities` omits.
      // In the list because leaving it out is how the two readings drifted apart unnoticed.
      { capabilities: [], adapters: [{ vendor: "claude", mode: "pty" }] },
      { capabilities: ["claude", "codex"], adapters: [{ vendor: "claude", mode: "sdk" }] },
      { capabilities: ["claude", "codex"], adapters: [{ vendor: "claude", mode: "pty" }] },
    ];
    for (const machine of machines) {
      expect([machine, vendorAvailability(machine, "claude").available])
        .toEqual([machine, terminalAvailability(machine, "claude").reason !== "cli-missing"]);
    }
  });
});

/**
 * Controlled wrapper, so a click really moves the selection the way both spawn surfaces drive it - and
 * so the args are computed from the same state the control renders from. The callers hold this state
 * themselves rather than letting the control own it, because the vendor can change under it.
 */
function Harness({ vendor, adapters, machine, onArgs }: {
  vendor: Vendor;
  /** What the target machine advertised; `undefined` (the default) is "it did not say". */
  adapters?: MachineCapability[];
  /** The whole roster row, for the cases that turn on `capabilities` or `unavailable`. */
  machine?: MachineAdvertisement;
  onArgs?: (a: unknown) => void;
}) {
  const [value, setValue] = useState<SpawnInterface>("chat");
  const target = machine ?? healthy(adapters);
  return (
    <>
      <SpawnModeChoice vendor={vendor} machine={target} value={value} onChange={setValue} />
      <button onClick={() => onArgs?.(spawnModeArgs(vendor, value, target))}>go</button>
    </>
  );
}

describe("SpawnModeChoice", () => {
  it.skipIf(PTY_GATED)("defaults to chat, and says what choosing chat costs", () => {
    render(<Harness vendor="claude" />);
    expect(checked("Chat")).toBe("true");
    expect(checked("Terminal + chat")).toBe("false");
    // The default's own trade, stated: reaching a terminal later is the T1 restart.
    expect(screen.getByText(/Adding one later restarts the agent/i)).toBeDefined();
  });

  it.skipIf(PTY_GATED)("offers no size picker at all - the terminal fits the pane it opens in", async () => {
    const user = userEvent.setup();
    const onArgs = vi.fn();
    render(<Harness vendor="claude" onArgs={onArgs} />);

    await user.click(radio("Terminal + chat"));
    // There used to be a second radiogroup here, the same preset list the rebind surfaces used,
    // because the size was fixed for the life of the binding. `pty.resize` retired all three.
    expect(screen.queryByRole("radiogroup", { name: "terminal size" })).toBeNull();

    await user.click(screen.getByText("go"));
    expect(onArgs).toHaveBeenCalledWith({ mode: "pty" });
  });

  /**
   * The accuracy guard, and the reason it asserts wording.
   *
   * **This test was pinned to the opposite claim, and the inversion is the record of why.** It used
   * to require the copy to say "No Allow / Deny prompt appears in CADRE … never routed or escalated
   * to other people", because that was true: `permission_request` came from exactly two
   * structured-API adapters, a PTY session's structure channel is the transcript tail, and
   * `manager.ts` reached neither `trackPendingRequest` nor `scheduleEscalation`. Multi-viewer
   * routing and async escalation were **inert**, and understating that would have been paid for by a
   * remote colleague watching Chat.
   *
   * Remote approvals (a `PreToolUse` hook on the same `tool_use_id`) made that copy false, so the
   * guard now points the other way: the old sentences must be *gone*, and the cost that replaced
   * them — the gate refusing a call nobody answers — must be stated, because it is the one a user
   * cannot discover afterwards. An agent stopped on an unanswered approval looks exactly like an
   * agent that has hung, which is the same failure mode the old wording existed to prevent.
   */
  it.skipIf(PTY_GATED)("states the approval cost that is true now: a gated call, refused if nobody answers", async () => {
    const user = userEvent.setup();
    render(<Harness vendor="claude" />);
    await user.click(radio("Terminal + chat"));

    // The claims that are no longer true must not survive as copy.
    expect(costs()).not.toMatch(/No Allow \/ Deny prompt appears in CADRE/i);
    expect(costs()).not.toMatch(/never routed or escalated/i);
    // What is true: which calls wait, that a person here answers them, and what silence costs.
    expect(costs()).toMatch(/wait for an Allow \/ Deny here/i);
    expect(costs()).toMatch(/write, run commands or reach the network/i);
    expect(costs()).toMatch(/refused/i);
    expect(costs()).toMatch(/left alone stops rather than carrying on/i);
    /*
      §3.2's lag, pinned from both sides because the wording was wrong in both directions in turn.

      Not "a turn at a time" (§3.2's own overstatement - measured, the unit is a content block), and not
      "slightly" ahead either (the first correction's understatement - a block is a whole message segment
      written only when finished, so the wait is unbounded).
    */
    expect(costs()).toMatch(/only when a whole block finishes/i);
    expect(costs()).not.toMatch(/turn at a time/i);
    expect(costs()).not.toMatch(/slightly (ahead|behind)/i);
    /*
      `permissionMode` is absent from `PtyArgs` and maps to no CLI flag, so the CLI's own configuration
      decides. Asserted as a statement about the *terminal* and not about "the Permissions setting above":
      that select has been deleted outright - it sent values the Claude CLI refuses outright - and copy
      pointing at a widget that is not there was already the wrong shape before it went.
    */
    expect(costs()).toMatch(/Approval settings come from the CLI/i);
    expect(costs()).not.toMatch(/setting above/i);
  });

  it.skipIf(PTY_GATED)("must not claim approvals stop working, because they do not", async () => {
    const user = userEvent.setup();
    render(<Harness vendor="claude" />);
    await user.click(radio("Terminal + chat"));
    /*
      A lease-holder answers the TUI's own prompt with a keystroke; `PtySession.respondPermission` says so
      where it refuses ("what is genuinely lost is attribution, not the ability to approve"). Copy telling
      users approval was impossible would be wrong.

      The negative list is broad on purpose - a review pointed out that the first version matched only
      three phrasings, so "Approvals stop working" and "Approval is impossible" would both have slipped
      through the guard that exists to catch exactly them.
    */
    for (const wrong of [
      /cannot approve/i,
      /can no longer approve/i,
      /unable to approve/i,
      /approvals? (are |is )?(disabled|impossible|unavailable|not possible|no longer possible)/i,
      /approvals? stops? working/i,
      /approvals? (do|does) not work/i,
      /no way to approve/i,
    ]) {
      expect(costs(), `the copy claims approval is impossible, which is false: ${String(wrong)}`).not.toMatch(wrong);
    }
    /*
      ...and it says how you actually do it. This assertion used to read `/typing in the Terminal
      view/`, which was the honest answer while the TUI owned the prompt. It is now "here", in CADRE,
      through the same Allow / Deny bar an `sdk` session uses — so the pin moved with the fact rather
      than being dropped, which is what keeps the guard meaningful.
    */
    expect(costs()).toMatch(/Allow \/ Deny here/i);
  });

  /**
   * **The sentence D9 rewrote, and the three things it has to keep saying.**
   *
   * It read "Only Claude can run in a terminal. Codex gives CADRE no way to tie its CLI to a known
   * conversation" - a per-vendor answer, and false of the one vendor it exempted the moment the gate
   * landed. A reader of a *Claude* spawn was shown a disabled Terminal option above a sentence saying
   * Claude was the one thing that could use it.
   *
   * Not `skipIf(PTY_GATED)`, unlike its neighbours: this is a claim about what the **gated** build
   * says, so it is the one test here that has to run now and be revisited when the row returns.
   *
   * Three-sided by design: name the gate (a decision, so nobody debugs an install), say no other
   * machine differs (the expensive thing a reader would otherwise try), and the per-vendor claim must
   * be **gone** rather than merely outweighed - asserted for `claude`, where its falsity is plain.
   */
  it("names the Preview gate for every vendor, rather than exempting one of them", () => {
    for (const vendor of ["codex", "claude"] as const) {
      const { unmount } = render(<Harness vendor={vendor} />);
      // Visible and disabled, not absent: a control missing for an unstated reason is the defect this
      // feature was already reported for once.
      expect(radio("Terminal + chat").disabled).toBe(true);
      const note = screen.getByRole("note", { name: "terminal unavailable, no adapter" });
      expect(note.textContent).toMatch(/gated off for the CADRE Preview/i);
      // Hedged with "running this build" on purpose - a machine that advertises the pair still beats
      // the table, so the absolute claim would be false in a mixed-version roster.
      expect(note.textContent).toMatch(/no other machine running this build will differ/i);
      expect(note.textContent).not.toMatch(/Only Claude can run in a terminal/i);
      // Not `node-pty` and not an install either: neither is why, for either vendor.
      expect(note.textContent).not.toMatch(/node-pty/);
      unmount();
    }
  });

  /**
   * **The precedence D9 inverted, and the machine that proves it has to be right.**
   *
   * `{ capabilities: [], adapters: [claude/pty] }` - a pair advertised for a vendor the machine says it
   * cannot launch. No daemon produces it (the probe that drops a vendor from `capabilities` drops its
   * pairs with it) but nothing on the wire forbids it, and `capabilities` is the field documented as
   * "can **actually** launch", so it decides.
   *
   * The `cli-missing` check used to be wrapped in `if (vendorCould)`, to keep `vendor` ranked above it.
   * D9 emptied that constant, which turned the check **off**: this machine started resolving to
   * `supported: true` through the advertisement branch, and every machine with no CLI at all started
   * hearing about a Preview gate instead of the install the daemon had already diagnosed - taking the
   * daemon's own sentence off the spawn dialog with it, since the note at the button defers to this one.
   *
   * Not gated on `PTY_GATED`: it is about the state of the world now, and it is the assertion the
   * skipped `resolves a machine that advertises a pair…` can no longer make.
   */
  it("lets capabilities outrank an advertised pty pair, so a missing CLI is still named", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Set CADRE_CLAUDE_PATH.";
    expect(terminalAvailability({ capabilities: [], adapters: [{ vendor: "claude", mode: "pty" }] }, "claude"))
      .toEqual({ supported: false, reason: "cli-missing" });
    expect(terminalAvailability(
      { capabilities: ["codex"], adapters: [{ vendor: "codex", mode: "sdk" }], unavailable: [{ vendor: "claude", reason: said }] },
      "claude",
    )).toEqual({ supported: false, reason: "cli-missing", detail: said });
    // ...and the two functions still agree, which is what stops the dialog explaining a refusal beside
    // a button willing to send it.
    for (const machine of [
      { capabilities: [] as Vendor[], adapters: [{ vendor: "claude", mode: "pty" } as const] },
      { capabilities: ["codex"] as Vendor[], adapters: [{ vendor: "codex", mode: "sdk" } as const] },
      { capabilities: ["claude", "codex"] as Vendor[], adapters: [{ vendor: "claude", mode: "sdk" } as const] },
      { capabilities: [] as Vendor[] },
    ]) {
      expect([machine, vendorAvailability(machine, "claude").available])
        .toEqual([machine, terminalAvailability(machine, "claude").reason !== "cli-missing"]);
    }
  });

  /*
    A test for "keeps terminal available when *any* offered vendor supports it, and names the ones
    that do not" stood here. It was the only exercise of `SpawnModeChoice`'s plural `vendors` prop,
    which existed for `SessionSpawnControls` - a spawn surface mounted nowhere in the app, now
    deleted. With one vendor the case is unreachable by construction: the costs list only renders
    when the vendor *is* terminal-capable, so there is never an unsupported name to print beside it.
    The prop and the bullet went with it rather than being left as a branch only this test could
    reach.
  */
  /**
   * The failure the constant could never describe: a healthy vendor on a machine that cannot run it.
   *
   * Before `adapters`, a daemon whose `node-pty` failed to load was indistinguishable from a working
   * one, so this surface offered Terminal and the user learned otherwise from a refusal *after*
   * committing. The option is now disabled up front - and the sentence has to name the machine, not
   * the vendor, because "Only Claude can run in a terminal" over a Claude spawn is simply false.
   */
  it.skipIf(PTY_GATED)("disables terminal on a machine that advertises no pty adapter, and blames the machine", () => {
    render(<Harness vendor="claude" adapters={[{ vendor: "claude", mode: "sdk" }]} />);
    expect(radio("Terminal + chat").disabled).toBe(true);
    const note = screen.getByRole("note", { name: "terminal unavailable on machine" });
    expect(note.textContent).toMatch(/but not in a terminal/i);
    expect(note.textContent).toMatch(/node-pty/);
    // The CLI *is* here - the machine listed `claude` in `capabilities` - which is what makes naming
    // a native module honest rather than a guess. Said out loud so the reader does not go and
    // reinstall a CLI that is already working.
    expect(note.textContent).toMatch(/This machine can run Claude/i);
    // The vendor sentence would be a lie here, and this is the one place a reader can find out why.
    expect(note.textContent).not.toMatch(/Only Claude can run in a terminal/i);
  });

  /**
   * **The misdirection this control shipped with.**
   *
   * A machine with no Claude Code advertises the same `adapters` as one whose `node-pty` failed to
   * load, and this note used to tell both of them the same story: "usually because node-pty failed
   * to load there". That sends somebody whose `claude` was never installed to debug a native module
   * - and it withholds the one fact that would fix their machine in a minute.
   *
   * So the assertions are two-sided by design: the right words must be here, and `node-pty` must be
   * **gone**. A sentence that named both would technically contain the truth and still leave the
   * reader choosing between two hypotheses the daemon had already decided between.
   */
  it.skipIf(PTY_GATED)("names a missing CLI as a missing CLI, and never as node-pty", () => {
    const said = "Claude Code was not found on PATH (looked for claude.exe). Install Claude Code, or set CADRE_CLAUDE_PATH to the full path of the executable.";
    render(<Harness vendor="claude" machine={{
      capabilities: ["codex"],
      adapters: [{ vendor: "codex", mode: "sdk" }],
      unavailable: [{ vendor: "claude", reason: said }],
    }} />);

    expect(radio("Terminal + chat").disabled).toBe(true);
    const note = screen.getByRole("note", { name: "terminal unavailable, no usable cli" });
    // The consequence a reader has to know *before* falling back to Chat: this machine cannot run
    // the vendor at all, so the other radio will not save them either. Stated as the consequence
    // rather than as "not found", because the daemon's reason is sometimes a shim it *did* find.
    expect(note.textContent).toMatch(/This machine cannot run Claude at all/i);
    expect(note.textContent).toMatch(/not in a terminal, and not in a chat/i);
    // The daemon's own sentence, verbatim - the executable it looked for, and the two fixes.
    expect(note.textContent).toContain(said);
    // The wrong diagnosis is absent, not merely outweighed.
    expect(note.textContent).not.toMatch(/node-pty/);
    expect(note.textContent).not.toMatch(/Only Claude can run in a terminal/i);
  });

  /**
   * The same conclusion for a machine across a relay, which carries `capabilities` but no
   * `unavailable` (protocol's `VendorUnavailable` is `daemon.info` only). The reason still has to be
   * right; only the daemon's sentence is missing, and the fallback says what to do without it.
   */
  it.skipIf(PTY_GATED)("still names the CLI for a remote machine, which sends no reason of its own", () => {
    render(<Harness vendor="claude" machine={{
      capabilities: ["codex"],
      adapters: [{ vendor: "codex", mode: "sdk" }],
    }} />);

    const note = screen.getByRole("note", { name: "terminal unavailable, no usable cli" });
    expect(note.textContent).toMatch(/This machine cannot run Claude at all/i);
    expect(note.textContent).toMatch(/found no usable claude executable/i);
    expect(note.textContent).toMatch(/CADRE_CLAUDE_PATH/);
    expect(note.textContent).not.toMatch(/node-pty/);
  });

  it("keeps offering terminal to a machine that advertises the pty adapter", async () => {
    const user = userEvent.setup();
    const onArgs = vi.fn();
    render(<Harness vendor="claude" adapters={[{ vendor: "claude", mode: "pty" }]} onArgs={onArgs} />);
    expect(radio("Terminal + chat").disabled).toBe(false);
    await user.click(radio("Terminal + chat"));
    await user.click(screen.getByText("go"));
    expect(onArgs).toHaveBeenCalledWith({ mode: "pty" });
  });

  /**
   * `role="radio"` promises a composite widget, and a row of plain buttons does not deliver one.
   *
   * Found by review: every option was its own Tab stop and the arrow keys did nothing, so the accessible
   * semantics described a control that did not exist. {@link RadioRow} implements the roving tabindex
   * and arrow handling; this is the only radiogroup in the dialog now that the size presets are gone,
   * but the component is still shared with every other `RadioRow` in the app.
   */
  it.skipIf(PTY_GATED)("is one tab stop with arrow-key navigation, not a row of buttons", async () => {
    const user = userEvent.setup();
    render(<Harness vendor="claude" />);

    // Exactly one option is tabbable, and it is the selected one.
    expect(radio("Chat").tabIndex).toBe(0);
    expect(radio("Terminal + chat").tabIndex).toBe(-1);

    radio("Chat").focus();
    await user.keyboard("{ArrowRight}");
    expect(checked("Terminal + chat")).toBe("true");
    expect(radio("Terminal + chat").tabIndex).toBe(0);
    expect(radio("Chat").tabIndex).toBe(-1);

    // ...and it wraps rather than dead-ending at the row's edge.
    await user.keyboard("{ArrowRight}");
    expect(checked("Chat")).toBe("true");
    await user.keyboard("{ArrowLeft}");
    expect(checked("Terminal + chat")).toBe("true");
  });

  it("skips an option that cannot be chosen, instead of selecting it", async () => {
    const user = userEvent.setup();
    render(<Harness vendor="codex" />);
    radio("Chat").focus();
    await user.keyboard("{ArrowRight}");
    // `Terminal + chat` is disabled for codex, so the only enabled option is Chat and it stays chosen -
    // arrowing onto a choice the daemon would refuse is worse than the arrow doing nothing.
    expect(checked("Chat")).toBe("true");
    expect(radio("Terminal + chat").tabIndex).toBe(-1);
  });

  it("connects the disabled option to the sentence explaining it", () => {
    render(<Harness vendor="codex" />);
    const terminal = radio("Terminal + chat");
    const noteId = terminal.getAttribute("aria-describedby");
    expect(noteId, "a disabled option is out of the tab order, so the explanation must be associated").toBeTruthy();
    const note = document.getElementById(noteId!);
    expect(note?.textContent).toMatch(/gated off for the CADRE Preview/i);
  });

});
