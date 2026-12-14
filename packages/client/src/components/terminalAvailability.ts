import { advertisesMode, TERMINAL_CAPABLE_VENDORS, type MachineCapability, type Vendor, type VendorUnavailable } from "@kax/protocol";
import { providerPluginOff } from "../store/providerPlugins.js";

/**
 * The vendors that have a `pty` adapter - **the fallback for a machine that has not said**, and no
 * longer the answer.
 *
 * **Claude only, and that is a design decision rather than a gap** (§5.3, measured against
 * `codex-cli 0.147.0`): a wrapper needs the native session id *before* the first byte, `claude` hands
 * it over with `--session-id`, and Codex has no equivalent for an interactive TUI - every channel that
 * looks like one is closed with evidence in that section. `packages/adapter/src/pty/adapter.ts`
 * declares `vendor = "claude"` and there is no second PTY adapter, so this list is the whole of it.
 *
 * It used to be the *only* source, because nothing on the wire said which modes a machine could
 * execute. The protocol now advertises them - `daemon.info.result`, `uplink.hello` and `MachineInfo`
 * all carry `adapters`, a set of `(vendor, mode)` pairs - so the *per-machine* half this constant
 * could never answer is answerable: a daemon whose `node-pty` failed to load registers no PTY adapter
 * (`cli/src/host.ts` probes and warns) and now says so, instead of refusing after the user has
 * already chosen the mode.
 *
 * **Use it only when `adapters` is absent**, which is a statement about the daemon and not about the
 * machine: an older daemon sends `capabilities` and no `adapters` at all, and reading that silence as
 * "runs nothing" would take the terminal away from every install that predates the field. Absent means
 * "not advertised" - fall back to what this client assumed before. Present-and-empty is the opposite
 * and is honoured literally: a daemon that advertises adapters and lists none has none.
 *
 * **Imported rather than declared here**, and the move is not tidying: the daemon refuses a Codex
 * terminal from the same table (`modeRefusal`), and `SessionPanel` states the limitation from it on
 * the *other* surface that offers a terminal. Three copies of "which vendors have a PTY adapter"
 * is three chances for the app to promise what the daemon will refuse.
 */

/**
 * Why the Terminal option is not on offer - because the three reasons are not interchangeable and
 * only two of them are anything the reader can act on.
 *
 * - `vendor` - no PTY adapter exists for this vendor anywhere, by design. Choosing another machine
 *   changes nothing.
 * - `cli-missing` - this machine cannot launch the vendor's CLI **at all**, so there is nothing for
 *   a terminal (or a chat) to attach to. The fix is an install or a path, and it is the reader's to
 *   make.
 * - `no-pty-adapter` - the CLI is here and the vendor *has* a PTY adapter, and this machine's daemon
 *   still advertised none. That is a property of that install (`node-pty` failed to load there), so
 *   another machine may well offer it.
 *
 * **`cli-missing` used to be told as `no-pty-adapter`, and that is the defect this member exists to
 * end.** Availability is probed rather than assumed since the daemon began reporting `capabilities`
 * it has actually resolved an executable for, so a machine with no `claude` on it advertises no
 * `claude/pty` pair - which the two-reason split read as "node-pty failed to load here" and said so.
 * A reader whose real problem is a CLI they never installed was sent to debug a native module.
 */
export type TerminalUnavailableReason = "vendor" | "cli-missing" | "no-pty-adapter";

export interface TerminalAvailability {
  supported: boolean;
  /** Set only when `supported` is false. */
  reason?: TerminalUnavailableReason;
  /**
   * The daemon's **own** sentence for `cli-missing` - the one the spawn would have failed with,
   * naming the executable it looked for and the two fixes. Present only for a local daemon, which is
   * the only one that carries `unavailable` (protocol's `VendorUnavailable` says why), so the copy
   * has to read without it.
   */
  detail?: string;
}

/**
 * What a machine said it can run - the three fields of the daemon's one advertisement pass, as a
 * client reads them back.
 *
 * Structurally a `MachineInfo` row, so every call site can pass the roster row it already holds
 * rather than projecting fields out of it and choosing, per surface, which of them to forget. That
 * choice is what this shape exists to remove: the surfaces used to take `adapters` alone, which
 * cannot tell "no PTY adapter here" from "no CLI here" even though the daemon sent both answers.
 */
export interface MachineAdvertisement {
  plugins?: readonly import("@kax/protocol").MachinePluginStateMsg[];
  /**
   * The vendors this machine can **actually launch** - a registered adapter *and* an executable it
   * resolved. Required rather than optional: it is the field that separates a missing CLI from a
   * missing `node-pty`, and a call site allowed to omit it would quietly get the old, wrong answer.
   * Every roster row has one (`MachineInfo.capabilities` defaults to `[]` on the wire).
   */
  capabilities: readonly Vendor[];
  /** The `(vendor, mode)` refinement, or `undefined` when the machine advertised nothing. */
  adapters?: MachineCapability[];
  /** The supported-but-unlaunchable remainder, with the daemon's reason. `daemon.info` only. */
  unavailable?: readonly VendorUnavailable[];
}

export interface VendorAvailability {
  available: boolean;
  /**
   * The daemon's own sentence for the refusal, when it sent one. Local daemons only, exactly as on
   * the wire - so every reader of this has to say something sensible without it.
   */
  detail?: string;
}

/**
 * Whether this machine can launch this vendor **at all** - in any mode, terminal or chat.
 *
 * The question every spawn surface has to ask before it offers to spawn, and the one that was only
 * ever asked about *terminals*: a machine with no Claude Code refuses a `pty` binding and an `sdk`
 * one alike, so a dialog that disables the Terminal radio on this and leaves Spawn enabled states
 * the truth in a sentence and contradicts it with a button.
 *
 * **The hard part is silence, not absence.** `capabilities` is `[]` in three quite different
 * situations: a machine that genuinely runs nothing, a daemon older than the probe (`MachineInfo`
 * defaults the field to `[]` on the wire), and the local roster row in the window between
 * `connectLocal` seeding `LOCAL_MACHINE` and `daemon.info.result` landing. Reading `[]` as "runs
 * nothing" would disable Spawn on all three, trading a refusal the daemon explains for a dead
 * button nobody can. So a refusal is returned only on a *statement*:
 *
 * - `unavailable` names the vendor - the daemon said so outright, and its sentence comes back as
 *   `detail`. This is the shape a machine with neither CLI sends, because the daemon omits
 *   `adapters` when the list is empty and lists both vendors here instead.
 * - `capabilities` is non-empty and this vendor is not in it - the machine enumerated what it can
 *   run and left this one out. The relay case, where `unavailable` is not carried at all
 *   (`VendorUnavailable` is `daemon.info` only), so there is no `detail` to pass on.
 * - `adapters` is present while `capabilities` is empty - "an empty list is the absence of an
 *   advertisement, not an advertisement of absence" cuts the other way here: a daemon that took the
 *   trouble to advertise `(vendor, mode)` pairs has spoken, so its empty `capabilities` is a claim.
 *
 * Anything else is silence and gets the benefit of the doubt - the same doubt
 * {@link terminalAvailability} gives it, so the two can never disagree about whether the machine
 * spoke.
 *
 * **One machine gets through, and it is a wire ambiguity rather than an oversight**: a current
 * daemon across a relay with *neither* CLI installed sends `capabilities: []`, no `adapters` (the
 * list would be empty) and no `unavailable` (it does not cross a relay) - which is byte-identical to
 * a daemon that predates the probe. Spawn stays live there and the refusal comes from the daemon, as
 * it did before this gate existed. That is the deliberate side of the trade: the same reading that
 * would catch it would kill the button on every healthy local install for the window before
 * `daemon.info.result` lands, and on every daemon older than the field, with no sentence that could
 * honestly explain either. Closing it needs a field that distinguishes "said nothing" from "runs
 * nothing" off-machine - `unavailable` on `MachineInfo`, or an explicit empty marker - which is a
 * protocol change, not a client one.
 */
export function vendorAvailability(
  machine: MachineAdvertisement | undefined,
  vendor: Vendor,
): VendorAvailability {
  if (providerPluginOff(machine, vendor)) return { available: false };
  const named = machine?.unavailable?.find((entry) => entry.vendor === vendor);
  if (named !== undefined) return { available: false, detail: named.reason };
  if (machine === undefined) return { available: true };
  if (machine.capabilities.includes(vendor)) return { available: true };
  const spoke = machine.capabilities.length > 0 || machine.adapters !== undefined;
  return spoke ? { available: false } : { available: true };
}

/**
 * Can this machine run this vendor in a terminal, and if not, which of the three reasons is it?
 *
 * `machine` is what the target machine advertised - the `daemon.info.result` fields for a local
 * daemon, the `MachineInfo` row for one reached over a relay - and `undefined` when it is not in the
 * roster at all.
 *
 * **The order of the branches is the claim, and D9 reversed the first two.** `vendor` used to
 * outrank `cli-missing`, because it was a *per-vendor* answer - `codex` alone - and "install the CLI
 * and you get a terminal" would have been a promise this build could not keep for it. Since D9
 * gated `pty` out of `VENDOR_MODES` for every vendor, `vendor` is true of all of them and so
 * distinguishes nothing, while `cli-missing` still names one machine's actionable fault - and its
 * copy does not promise a terminal either ("not in a terminal, **and not in a chat**"). Leaving
 * `vendor` on top withheld the daemon's own "no `claude` on PATH" sentence from the one surface
 * carrying it, which is how the spawn dialog came to disable Spawn over a paragraph about a Preview
 * gate. `cli-missing` outranks `no-pty-adapter` for the original reason: a machine that cannot
 * launch the CLI has not said anything about `node-pty` at all - its PTY adapter is filtered out by
 * the same probe that dropped the vendor from `capabilities`, so reading that absence as a
 * native-module failure is inventing a fault.
 *
 * The `cli-missing` half is {@link vendorAvailability} rather than a second reading of the same
 * fields, and that is not tidying: the Spawn button is gated on one and this note is drawn from the
 * other, so any divergence between them renders as a paragraph explaining a refusal beside a button
 * that is happy to send it - which is the defect one field-reading was already responsible for.
 */
export function terminalAvailability(
  machine: MachineAdvertisement | undefined,
  vendor: Vendor,
): TerminalAvailability {
  const adapters = machine?.adapters;
  const vendorCould = TERMINAL_CAPABLE_VENDORS.includes(vendor);
  /*
    `cli-missing` first, so that this function and the Spawn gate cannot contradict each other on a
    machine whose two advertisement fields contradict *it*.

    The shape is `{ capabilities: [], adapters: [{ vendor: "claude", mode: "pty" }] }` - a pair
    advertised for a vendor the machine did not list as runnable. The daemon does not produce it (the
    probe that drops a vendor from `capabilities` drops its pairs in the same pass), but nothing on
    the wire forbids it, and answering it by reading `adapters` here while the button reads
    `capabilities` renders as an offered Terminal option above a sentence saying the machine cannot
    run the vendor at all. One field decides, and it is the one documented as "can **actually**
    launch".

    **Unconditional now.** It was gated on `vendorCould` to protect the precedence above, and D9
    emptied that constant - so the gate turned the check off entirely, and this contradictory machine
    started resolving to `supported: true` through the `adapters` branch below.
  */
  const cli = vendorAvailability(machine, vendor);
  if (!cli.available) {
    return { supported: false, reason: "cli-missing", ...(cli.detail === undefined ? {} : { detail: cli.detail }) };
  }
  /*
    **A machine that has advertised the pair beats the constant.** `TERMINAL_CAPABLE_VENDORS` is the
    fallback for a daemon that predates mode advertisement, and reading it as authoritative would
    hide a PTY adapter somebody has actually registered - which is what "believes a daemon that
    advertises a codex terminal over the client's own table" pins.
  */
  if (adapters !== undefined && advertisesMode(adapters, vendor, "pty")) return { supported: true };
  /*
    No PTY adapter for this vendor anywhere, and no machine claimed otherwise - so nothing about the
    CLI can change the answer. Since D9 this is the arm **every** vendor takes, because
    `TERMINAL_CAPABLE_VENDORS` derives from a table with no `pty` row left in it; see
    `spawn.spawnModeChoice.terminalGated` for what it says and why.
  */
  if (!vendorCould) return { supported: false, reason: "vendor" };
  // Not advertised: fall back to the constant, exactly as this surface answered before the field
  // existed. Absent means "this daemon predates mode advertisement", never "it registered none".
  if (adapters === undefined) return { supported: true };
  return { supported: false, reason: "no-pty-adapter" };
}

export function machineSupportsTerminal(machine: MachineAdvertisement | undefined, vendor: Vendor): boolean {
  return terminalAvailability(machine, vendor).supported;
}
