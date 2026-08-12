/**
 * The spawn-time interface choice: `SpawnArgs.mode` reaching the wire, and the costs it commits to.
 *
 * Two things are under test and they are different in kind. The first is arithmetic - which `args` a
 * given (vendor, choice, size) produces - and it is where the actual bug lived: every spawn surface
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
  type SpawnInterface,
} from "./SpawnModeChoice.js";
import { DEFAULT_TERMINAL_SIZE, type TerminalSize } from "./terminalSize.js";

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
    expect(spawnModeArgs("claude", "chat", DEFAULT_TERMINAL_SIZE, undefined)).toEqual({});
  });

  it("sends mode and the chosen size for a terminal session", () => {
    expect(spawnModeArgs("claude", "terminal", { cols: 120, rows: 36 }, undefined)).toEqual({
      mode: "pty",
      cols: 120,
      rows: 36,
    });
  });

  it("falls back to chat for a vendor with no pty adapter, so the daemon is never asked to refuse", () => {
    // §5.3: `codex` cannot be pinned to a session id before its first byte, so there is no codex PTY
    // adapter. Sending `mode: "pty"` anyway would earn an error banner instead of a session.
    expect(spawnModeArgs("codex", "terminal", { cols: 120, rows: 36 }, undefined)).toEqual({});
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
  it("prefers what the machine advertised, and treats absent as unknown rather than as none", () => {
    const withPty: MachineCapability[] = [{ vendor: "claude", mode: "sdk" }, { vendor: "claude", mode: "pty" }];
    const sdkOnly: MachineCapability[] = [{ vendor: "claude", mode: "sdk" }, { vendor: "codex", mode: "sdk" }];

    // Advertised and present: offered.
    expect(machineSupportsTerminal(withPty, "claude")).toBe(true);
    expect(spawnModeArgs("claude", "terminal", { cols: 120, rows: 36 }, withPty)).toEqual({ mode: "pty", cols: 120, rows: 36 });

    // Advertised and absent from the list: refused, and blamed on the machine rather than the vendor -
    // `claude` does have a PTY adapter, this install did not register one.
    expect(machineSupportsTerminal(sdkOnly, "claude")).toBe(false);
    expect(terminalAvailability(sdkOnly, "claude")).toEqual({ supported: false, reason: "machine" });
    expect(spawnModeArgs("claude", "terminal", { cols: 120, rows: 36 }, sdkOnly)).toEqual({});

    // Advertised as empty is a statement, not a silence: nothing is offered.
    expect(machineSupportsTerminal([], "claude")).toBe(false);

    // Not advertised at all: fall back to the vendor constant, exactly as before the field existed.
    expect(machineSupportsTerminal(undefined, "claude")).toBe(true);
    expect(terminalAvailability(undefined, "claude")).toEqual({ supported: true });

    // A vendor with no PTY adapter anywhere is the vendor's fault however the machine answers.
    expect(terminalAvailability(sdkOnly, "codex")).toEqual({ supported: false, reason: "vendor" });
    expect(terminalAvailability(undefined, "codex")).toEqual({ supported: false, reason: "vendor" });
  });
});

/**
 * Controlled wrapper, so a click really moves the selection the way both spawn surfaces drive it - and
 * so the args are computed from the same state the control renders from. The callers hold this state
 * themselves rather than letting the control own it, because the vendor can change under it.
 */
function Harness({ vendor, adapters, onArgs }: {
  vendor: Vendor;
  /** What the target machine advertised; `undefined` (the default) is "it did not say". */
  adapters?: MachineCapability[];
  onArgs?: (a: unknown) => void;
}) {
  const [value, setValue] = useState<SpawnInterface>("chat");
  const [size, setSize] = useState<TerminalSize>(DEFAULT_TERMINAL_SIZE);
  return (
    <>
      <SpawnModeChoice vendor={vendor} adapters={adapters} value={value} size={size} onChange={setValue} onSize={setSize} />
      <button onClick={() => onArgs?.(spawnModeArgs(vendor, value, size, adapters))}>go</button>
    </>
  );
}

describe("SpawnModeChoice", () => {
  it("defaults to chat, and says what choosing chat costs", () => {
    render(<Harness vendor="claude" />);
    expect(checked("Chat")).toBe("true");
    expect(checked("Terminal + chat")).toBe("false");
    // The default's own trade, stated: reaching a terminal later is the T1 restart.
    expect(screen.getByText(/Adding one later restarts the agent/i)).toBeDefined();
    // No size picker until there is a terminal to size.
    expect(screen.queryByRole("radiogroup", { name: "terminal size" })).toBeNull();
  });

  it("offers the size picker only under terminal, and reuses the one the rebind surfaces use", async () => {
    const user = userEvent.setup();
    const onArgs = vi.fn();
    render(<Harness vendor="claude" onArgs={onArgs} />);

    await user.click(radio("Terminal + chat"));
    expect(screen.getByRole("radiogroup", { name: "terminal size" })).toBeDefined();
    // The shared preset list (§7.3), not a second one invented for spawn.
    expect(radio("80 × 24").getAttribute("aria-checked")).toBe("true");
    await user.click(radio("160 × 48"));

    await user.click(screen.getByText("go"));
    expect(onArgs).toHaveBeenCalledWith({ mode: "pty", cols: 160, rows: 48 });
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
  it("states the approval cost that is true now: a gated call, refused if nobody answers", async () => {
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

  it("must not claim approvals stop working, because they do not", async () => {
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

  it("disables terminal for a vendor that has none, and says why rather than hiding it", () => {
    render(<Harness vendor="codex" />);
    // Visible and disabled, not absent: a control missing for an unstated reason is the defect this
    // feature was already reported for once.
    expect(radio("Terminal + chat").disabled).toBe(true);
    const note = screen.getByRole("note", { name: "terminal unavailable for vendor" });
    expect(note.textContent).toMatch(/Only Claude can run in a terminal/i);
    expect(note.textContent).toMatch(/Codex/);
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
  it("disables terminal on a machine that advertises no pty adapter, and blames the machine", () => {
    render(<Harness vendor="claude" adapters={[{ vendor: "claude", mode: "sdk" }]} />);
    expect(radio("Terminal + chat").disabled).toBe(true);
    const note = screen.getByRole("note", { name: "terminal unavailable on machine" });
    expect(note.textContent).toMatch(/This machine cannot run Claude in a terminal/i);
    expect(note.textContent).toMatch(/node-pty/);
    // The vendor sentence would be a lie here, and this is the one place a reader can find out why.
    expect(note.textContent).not.toMatch(/Only Claude can run in a terminal/i);
  });

  it("keeps offering terminal to a machine that advertises the pty adapter", async () => {
    const user = userEvent.setup();
    const onArgs = vi.fn();
    render(<Harness vendor="claude" adapters={[{ vendor: "claude", mode: "pty" }]} onArgs={onArgs} />);
    expect(radio("Terminal + chat").disabled).toBe(false);
    await user.click(radio("Terminal + chat"));
    await user.click(screen.getByText("go"));
    expect(onArgs).toHaveBeenCalledWith({ mode: "pty", cols: 80, rows: 24 });
  });

  /**
   * `role="radio"` promises a composite widget, and a row of plain buttons does not deliver one.
   *
   * Found by review: every option was its own Tab stop and the arrow keys did nothing, so the accessible
   * semantics described a control that did not exist. {@link RadioRow} now implements the roving tabindex
   * and arrow handling for this group *and* for the terminal-size presets beside it, because two
   * radiogroups one Tab apart behaving differently is worse than either behaving badly alone.
   */
  it("is one tab stop with arrow-key navigation, not a row of buttons", async () => {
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
    expect(note?.textContent).toMatch(/Only Claude can run in a terminal/i);
  });

  /**
   * The size presets are the *other* radiogroup in this dialog, and they share the implementation - so
   * they are asserted here rather than left to inherit the fix silently.
   */
  it("gives the size presets the same keyboard semantics", async () => {
    const user = userEvent.setup();
    const onArgs = vi.fn();
    render(<Harness vendor="claude" onArgs={onArgs} />);
    await user.click(radio("Terminal + chat"));

    expect(radio("80 × 24").tabIndex).toBe(0);
    expect(radio("100 × 30").tabIndex).toBe(-1);
    radio("80 × 24").focus();
    await user.keyboard("{ArrowRight}");
    expect(radio("100 × 30").getAttribute("aria-checked")).toBe("true");
    await user.keyboard("{End}");
    expect(radio("160 × 48").getAttribute("aria-checked")).toBe("true");

    await user.click(screen.getByText("go"));
    expect(onArgs).toHaveBeenCalledWith({ mode: "pty", cols: 160, rows: 48 });
  });
});
