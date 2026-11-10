import {
  advertisesMode,
  PROVIDERS,
  TERMINAL_CAPABLE_VENDORS,
  type MachineCapability,
  type Vendor,
  type VendorUnavailable,
} from "@cadre/protocol";
import { Trans } from "react-i18next";
import { providerPluginOff } from "../store/providerPlugins.js";
import { RadioRow } from "./RadioRow.js";
import { useT, type MessageKey } from "../i18n/index.js";

/**
 * Which interface a session is **born** with - the choice `SpawnArgs.mode` has always accepted and no
 * spawn surface ever made.
 *
 * ## Why this exists at all
 *
 * A session in `pty` mode already has both views and switching between them is free: `SessionPanel`
 * builds `viewKinds = ["chat"]` and pushes `"terminal"` when `mode === "pty"`, so one `claude` process
 * feeds two panes - the terminal renders its PTY bytes, the chat renders the transcript its tail
 * writes. Nothing needed building for that. What was missing was **reachability**: `SpawnArgs.mode`
 * and `cols`/`rows` exist in the protocol and `SessionManager.spawn` resolves the adapter by mode, but
 * every spawn in this client sent `args` without one, so every session was born `sdk` - a mode with no
 * terminal - and the only way to a terminal was a T1 rebind that restarts the agent. This is the same
 * decision, taken at the one moment it costs nothing.
 *
 * ## Why `chat` is still the default
 *
 * §3 says so ("`sdk` remains the default. `pty` is opt-in per conversation").
 *
 * **The strongest reason it used to give is gone, and saying so is the point of this paragraph.**
 * The argument was that `pty` mode produced no `permission_request` at all — only
 * `claude/adapter.ts` and `codex-app-server/adapter.ts` emitted one, a PTY session's structure
 * channel is the transcript tail, and `manager.ts` gates both `trackPendingRequest` and
 * `scheduleEscalation` on that event — so CADRE's whole approval apparatus was **inert, not
 * degraded**. Remote approvals now restore it through a `PreToolUse` hook (`pty/approval-hook.ts`),
 * on the same `tool_use_id`, so multi-viewer routing and async escalation work in a terminal
 * session exactly as they do in an SDK one.
 *
 * What replaces it is smaller but real: the gate **denies when nobody answers**, so a terminal
 * session left unattended stops rather than continuing. That is a cost of the mode a chooser should
 * know about, not a reason it cannot be chosen — and it is stated on the control below.
 *
 * Three smaller reasons still point at `chat`, and they are recorded because each of them would be a
 * *regression in the default path* rather than a preference:
 *
 * - `pty` exists for `claude` only, so it cannot be the default for `codex` and a default that changes
 *   meaning per vendor is not one;
 * - `permissionMode` is not in `PtyArgs` and maps to no CLI flag, so a `pty` default would put every
 *   session on the CLI's own approval configuration rather than CADRE's. (No caller sends the key any
 *   more - the deleted `SpawnFlow` carried the measurement - but the asymmetry is unchanged.)
 * - a daemon whose `node-pty` fails to load registers no PTY adapter at all (`cli/src/host.ts` probes
 *   and warns), so a `pty` default would make the *first spawn* fail on installs where it works today.
 *
 * The liveness cost is **not** the reason, though §3.2's "turn-granular" would make it sound like one.
 * Measured, chat updates per content block rather than per turn - but a block is a whole message
 * segment and is written only when finished, so on a long answer chat can still sit empty while the TUI
 * streams. It is a real cost, sometimes a large one, and with the approval gap closed it is now the
 * *largest* remaining one — but it degrades one reader's experience rather than removing a guarantee,
 * which is why it still does not decide the default on its own.
 *
 * `chat` stays the default and the terminal is one radio button away, which is the whole of what was
 * missing. Changing the default is a spec-and-daemon decision (§3 states it), not one for whichever GUI
 * surface happens to spawn.
 *
 * Every cost is stated on this control rather than discovered later, because none of them is visible
 * afterwards: an approval prompt that never arrives looks like a stalled agent, and a chat view waiting
 * on an unfinished block looks like one too.
 */
export type SpawnInterface = "chat" | "terminal";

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
  plugins?: readonly import("@cadre/protocol").MachinePluginStateMsg[];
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

/**
 * What the spawn will actually ask for, given what the user picked, which vendor they picked it for,
 * and what the target machine says it can run.
 *
 * A single derivation shared by the control and the caller, deliberately: the vendor can change after
 * the interface was chosen (both spawn surfaces let you pick `claude`, then `terminal`, then `codex`),
 * and correcting that in an effect would leave one render in which the radio and the outgoing `args`
 * disagree - which is the render the user clicks Spawn in.
 *
 * `machine` is a **required** parameter rather than an optional one even though `undefined` is a
 * legitimate value: every caller has to decide which machine it is asking about, and a defaulted
 * parameter would let a new call site silently fall back to the constant for a machine that had
 * already answered.
 */
export function effectiveSpawnInterface(
  vendor: Vendor,
  chosen: SpawnInterface,
  machine: MachineAdvertisement | undefined,
): SpawnInterface {
  return chosen === "terminal" && machineSupportsTerminal(machine, vendor) ? "terminal" : "chat";
}

/**
 * The `session.spawn` `args` this choice contributes - **nothing at all** for `chat`.
 *
 * Not `mode: "sdk"`: omitting the key is what every spawn sent before this control existed, and it is
 * the branch the daemon resolves with `registry.resolve(vendor, adapterId)` rather than
 * `resolveForMode`. Sending the mode explicitly would route the default path through code it has never
 * used, to express the same intent.
 *
 * **No `cols`/`rows`.** They used to travel with `mode: "pty"` because the size was fixed when the
 * binding was created and this was the moment to choose it. The terminal fits itself to the pane it
 * opens in now (`pty.resize`), so a size here would be a guess about a rectangle that does not exist
 * yet - and the daemon's own default is the one the child is born at for the frame before the first
 * measurement.
 */
export function spawnModeArgs(
  vendor: Vendor,
  chosen: SpawnInterface,
  machine: MachineAdvertisement | undefined,
): Record<string, unknown> {
  if (effectiveSpawnInterface(vendor, chosen, machine) !== "terminal") return {};
  return { mode: "pty" };
}

/**
 * The vendor as this note names it — a proper noun, read off the provider descriptor
 * (`@cadre/protocol`'s `PROVIDERS`) so the map cannot drift. Untranslated for that reason.
 *
 * `gemini` is deliberately **absent**, exactly as it always was: the note prints the raw vendor id
 * for a provider this map does not cover, and widening it changes what a reader sees.
 */
const VENDOR_LABELS: Record<string, string> = {
  claude: PROVIDERS.claude.label,
  codex: PROVIDERS.codex.label,
};

/**
 * The CLI the `cli-missing` sentence falls back to, for the machines that send no `unavailable` of
 * their own — the two native vendors whose resolvers this note was written against. Read from the
 * descriptors so the executable and its variable cannot drift from the daemon's.
 *
 * The daemon's own message is better than this in every way when it exists (it knows the platform's
 * executable name and the exact search it did), so this is only ever the relay case's answer.
 * `gemini` is absent here too, and for the same reason as above: adding it changes the printed
 * variable, which is a change of its own.
 */
const VENDOR_CLI: Partial<Record<string, { exe: string; env: string }>> = {
  claude: { exe: PROVIDERS.claude.executable.command, env: PROVIDERS.claude.executable.envVar },
  codex: { exe: PROVIDERS.codex.executable.command, env: PROVIDERS.codex.executable.envVar },
};

/**
 * Which sentence a refusal gets, said once for the screen reader and once for the eye.
 *
 * The `aria-label`s are the reason names in English rather than a single "terminal unavailable",
 * because a disabled option is out of the tab order and this note is the only thing that will be
 * read out to explain it - and three reasons read out as one word is the same misdirection this
 * split exists to remove.
 *
 * **`cli-missing` is labelled "no usable cli" rather than "cli not installed", and the distinction
 * is the same one that rewrote the sentence below.** `unavailable[].reason` is whatever the resolver
 * refused with, and only one of its forms is an absence: it also reports a `.cmd` shim on `PATH`
 * that Node cannot spawn, and a `CADRE_CLAUDE_PATH` that is set but not absolute. Both of those are
 * CLIs that *are* installed, so a label promising otherwise would hand a screen-reader user the
 * wrong diagnosis while the visible text - the daemon's own - had the right one.
 *
 * **`vendor` is labelled "no adapter" rather than "for vendor"**, and the rename is not cosmetic.
 * Since D9 the arm is reached for every vendor, so "for vendor" described a per-vendor answer that no
 * longer exists - and it collided with `getByLabelText(/vendor/i)`, which is how the *vendor select*
 * on the same dialog is found, so a note that suddenly renders for `claude` made that query
 * ambiguous. "no adapter" stays true whether the gate stands or lifts.
 *
 * **Keys, not labels.** This is module scope, so a resolved string would be fixed at import and the
 * three notes would keep their launch-time language for the life of the process. `as const
 * satisfies Record<…, MessageKey>` keeps each value a literal (which is what `t` accepts) while
 * still checking that every one of them names a real catalog entry.
 */
const UNAVAILABLE_LABEL_KEYS = {
  vendor: "spawn.spawnModeChoice.unavailableVendorAria",
  "cli-missing": "spawn.spawnModeChoice.unavailableCliAria",
  "no-pty-adapter": "spawn.spawnModeChoice.unavailableMachineAria",
} as const satisfies Record<TerminalUnavailableReason, MessageKey>;

/**
 * What every surface says when the terminal is gated out of the product rather than missing from a
 * machine - **one sentence, in one place**, because three surfaces say it (this control, the session
 * pane's standing note and the terminal view's placeholder) and three hand-written versions of one
 * fact is how a reader comes to believe they are three different problems. The daemon says it too,
 * from `modeRefusal(vendor, "pty", …)` in `@cadre/protocol`; that one is the refusal on the wire and
 * this one is the copy that stops the click from being made at all.
 *
 * Three clauses, and each of them is load-bearing:
 *
 * - **"gated off for the CADRE Preview"** - a decision, not breakage. The sentence this replaced
 *   ("CADRE has no terminal adapter for it … a known limitation of CADRE") was written when the arm
 *   meant Codex alone, and read to a Claude user as a permanent boundary of the product. It is not
 *   one: the adapter exists, compiles and is tested.
 * - **"retained rather than removed"** - so nobody files the feature as deleted, and so the sentence
 *   does not have to be unwritten when the gate lifts (ACP alignment design D9: re-enabling is one
 *   `VENDOR_MODES` row plus one registration line).
 * - **"no other machine running this build will differ"** - the one thing a reader would otherwise
 *   try, and the expensive one: this is the sentence that stops somebody installing a daemon
 *   elsewhere to chase a terminal that is gated everywhere. **"running this build" is a hedge and it
 *   is load-bearing**, because the unhedged claim is false: {@link terminalAvailability} lets a
 *   machine that *advertises* the pair beat this table, so a roster holding a daemon from before the
 *   gate really does have one machine offering a terminal and another showing this sentence. Review
 *   caught the absolute version; the hedge keeps the sentence doing its job without asserting
 *   something the same file deliberately allows.
 *
 * Why it names the fail-open approval gate: it is the reason (D9), it is short, and a limitation with
 * no stated cause reads as an arbitrary one. The daemon's own message names the same two paths.
 *
 * **It says nothing per vendor, and that is copied from the protocol rather than decided here.**
 * `modeRefusal(vendor, "pty", …)` stopped varying by vendor at D9 for the stated reason that "the
 * answer no longer varies by vendor: the mode is gated off for all of them", with Codex's own
 * separate reason recorded on `VENDOR_MODES` against the gate lifting. A client sentence that
 * reintroduced the distinction would be the second spelling of one fact that both files warn about.
 */
/*
 * The sentence lives at `spawn.spawnModeChoice.terminalGated` and every surface reads it through
 * `t()`. There is no `TERMINAL_GATED_NOTE` constant any more.
 *
 * There was one, briefly, aliasing the English catalog entry so that `SessionPanel` and
 * `terminal/TerminalView` could keep importing the name they already used. It rendered English into
 * a Chinese UI -- visibly, as the standing banner across the top of the session pane -- because a
 * `t()` call at module scope would freeze the language at import, so the constant could only ever
 * hold one language. Both callers now translate at render, which is the only place the locale is
 * known, and the "one sentence, in one place" rule is kept by the catalog key rather than by a
 * shared constant.
 */

/**
 * Ties the disabled Terminal option to the sentence that explains it.
 *
 * Exported since #77, because the disabled Spawn button points here too: when this note is the one
 * carrying the daemon's reason, the button's own sentence states the consequence and defers the
 * cause rather than printing five identical lines under it - and a screen reader that follows only
 * the button would otherwise hear the consequence with no fix attached.
 */
export const UNSUPPORTED_NOTE_ID = "spawn-interface-terminal-unavailable";

/**
 * The two options, and the consequences of each, on the surface where a session is created.
 *
 * ## It has no caller, deliberately, and is kept rather than deleted
 *
 * Design 2026-08-21 **D10** dropped the interface choice when `SpawnFlow` was replaced by the
 * composer: under the Preview pty gate `TERMINAL_CAPABLE_VENDORS` is empty, so this control had one
 * selectable value and a radio pair that cannot move is worse than no radio pair. The gate is a
 * *product* decision with a date on it, not a removal - so the control, its translations and its own
 * tests stay, and `e2e/pty-live-sync.spec.ts` names the two lines that put it back on the strip.
 *
 * Everything else exported from this module **is** live: `vendorAvailability`, `terminalAvailability`
 * and `VendorUnavailableNote` are what the composer, the session pane and the terminal view use to
 * answer "can this machine run this vendor at all".
 *
 * A radio group rather than a checkbox or a toggle: these are two ways to run the same conversation,
 * neither of them "on". Nothing is running yet, so there is no process to restart - which is why
 * this was the one terminal surface that never needed a confirmation, back when the others did.
 *
 * **One vendor, because the one spawn surface in the app names it before this control renders.** This
 * took `vendors: Vendor[]` while `SessionSpawnControls` existed - a second surface whose vendor was
 * the *button you pressed*, so the choice had to be made before any vendor was picked. That surface
 * was mounted nowhere and has been deleted, and with a single vendor the plural half was unreachable
 * by construction: "terminal is offered when *any* vendor supports it" and the "X cannot run in a
 * terminal" footnote can only differ from the singular answer when the list has two entries in it.
 * Kept only in {@link effectiveSpawnInterface}, which still reconciles the choice against the vendor
 * at the moment of the spawn - the vendor select above this control can change after the interface
 * was chosen.
 *
 * There is no size picker here any more, and no size in {@link spawnModeArgs}: it used to be the
 * *same* picker the rebind surfaces used, because size was a property of the binding and choosing it
 * at spawn was the one moment it cost nothing. A terminal that fits its pane leaves nothing to pick.
 */
export function SpawnModeChoice({
  vendor,
  machine,
  value,
  onChange,
}: {
  /** The vendor the surface has already narrowed to - the select above this control. */
  vendor: Vendor;
  /**
   * What the **target machine** advertised - its roster row, or `undefined` when it is not in the
   * roster. Required rather than optional: the surface above knows which machine it is spawning on,
   * and a defaulted prop would let it forget to say.
   *
   * The whole row rather than its `adapters`, because the refusal below has to distinguish a machine
   * with no PTY adapter from one with no CLI at all, and only `capabilities`/`unavailable` say which.
   */
  machine: MachineAdvertisement | undefined;
  value: SpawnInterface;
  onChange: (next: SpawnInterface) => void;
}) {
  const availability = terminalAvailability(machine, vendor);
  const supported = availability.supported;
  const selected = value === "terminal" && supported;
  const t = useT();
  const vendorName = VENDOR_LABELS[vendor] ?? vendor;
  const cli = VENDOR_CLI[vendor];
  return (
    <div className="flex flex-col gap-1">
      <RadioRow
        label={t("spawn.spawnModeChoice.interfaceAria")}
        onSelect={(id) => onChange(id === "terminal" ? "terminal" : "chat")}
        options={[
          { id: "chat", label: t("spawn.spawnModeChoice.optionChat"), selected: !selected, className: optionClass(!selected) },
          {
            id: "terminal",
            label: t("spawn.spawnModeChoice.optionTerminal"),
            selected,
            /*
              `disabled`, and the sentence below says why. A control that is simply absent for a reason
              nobody states is indistinguishable from one that is broken - which is how the *previous*
              gap in this feature was reported - so the unsupported case keeps the option visible and
              explains it, rather than quietly offering `codex` one fewer choice than `claude`.

              `describedBy` is what carries that sentence to somebody who cannot see it. A disabled
              option is out of the tab order, so without the association the explanation exists only
              for readers who happen to look just below it.
            */
            disabled: !supported,
            ...(supported ? {} : { describedBy: UNSUPPORTED_NOTE_ID }),
            className: optionClass(selected, !supported),
          },
        ]}
      />
      {!supported ? (
        /*
          Three different sentences, because there are three different reasons and each one sends the
          reader somewhere else: at a Preview gate, at a package manager, or at a native module. A
          single sentence would be false to at least two of them - and the wrong one of the three is
          worse than none, which is what this control shipped: it named `node-pty` for a machine that
          had simply never installed the CLI. `aria-label` follows the reason for the same purpose.

          Only the first is reachable in a Preview build (D9 empties `TERMINAL_CAPABLE_VENDORS`, and
          `no-pty-adapter` needs a vendor that constant covers). The other two are kept because the
          gate is one table row, exactly as the adapter behind it is kept - and `cli-missing` is
          reached today by a machine that advertises a `pty` pair it cannot launch.
        */
        <p
          id={UNSUPPORTED_NOTE_ID}
          role="note"
          aria-label={t(UNAVAILABLE_LABEL_KEYS[availability.reason ?? "vendor"])}
          className="text-xs text-muted-foreground"
        >
          {availability.reason === "cli-missing" ? (
            /*
              The reason this issue exists, and it is deliberately not about terminals first: a
              machine that cannot launch the CLI cannot run this vendor *at all*, so a reader told
              only that the terminal is missing would pick Chat and fail again.

              **The lead-in does not say what went wrong, and that is deliberate** - it was drafted
              as "CADRE cannot find the `claude` executable" and the first render showed why that is
              wrong. `unavailable.reason` is whatever the resolver refused with, and "not found on
              PATH" is only one of them: it also reports a `.cmd` shim Node cannot spawn, and a
              `CADRE_CLAUDE_PATH` that is set but not absolute. Both are executables CADRE *found*.
              So this sentence states the consequence, which is true of all of them, and the
              daemon's own words state the cause - verbatim, because a paraphrase would be this
              client guessing at a search it did not perform.
            */
            <>
              {t("spawn.spawnModeChoice.cliMissingLead", { vendor: vendorName })}{" "}
              {availability.detail ?? (
                /* `Trans`, not three `t()` calls: the executable and the path variable sit inside
                   the sentence, and where they fall is the translator's decision. */
                <Trans
                  i18nKey="spawn.vendorCli.fallback"
                  values={{
                    exe: cli?.exe ?? vendor,
                    vendor: vendorName,
                    env: cli?.env ?? t("spawn.vendorCli.pathVariable"),
                  }}
                  components={{ exe: <code />, env: <code /> }}
                />
              )}
            </>
          ) : availability.reason === "no-pty-adapter" ? (
            /*
              Named by vendor, not by machine. `terminalAvailability` only established that *this
              vendor* has no advertised PTY adapter here - "this machine cannot run a terminal" is
              the same claim only for as long as `claude` is the sole terminal-capable vendor, and
              would become false the day a second one lands. The claim is written to match the check.

              The first clause is new and is what makes `node-pty` an honest thing to name here: this
              branch is reached only when the machine listed the vendor in `capabilities`, so the CLI
              really is there and the missing adapter really is the local one.
            */
            <Trans
              i18nKey="spawn.spawnModeChoice.noPtyAdapter"
              values={{ vendor: vendorName }}
              components={{ mono: <code /> }}
            />
          ) : (
            /*
              The product-wide gate (D9), and the arm every vendor reaches while it stands. It used to
              read "Only Claude can run in a terminal. {vendor} gives CADRE no way to tie its CLI to a
              known conversation" - a per-vendor sentence that is now false of the only vendor it
              exempted, which is why the copy moved to the shared catalog key rather than being
              re-pointed at a different vendor.
            */
            /* The *translated* sentence. `TERMINAL_GATED_NOTE` above is the same copy frozen in
                English for the two callers outside this file that still import the constant. */
            <>{t("spawn.spawnModeChoice.terminalGated")}</>
          )}
        </p>
      ) : selected ? (
        <div className="flex flex-col gap-1">
          <ul aria-label={t("spawn.spawnModeChoice.costsAria")} className="list-disc space-y-0.5 pl-5 text-xs text-muted-foreground">
            <li>{t("spawn.spawnModeChoice.costBothViews")}</li>
            {/*
              §3.2, corrected **twice** - once for being too pessimistic and once for the correction being
              too optimistic. Both are worth recording, because the honest claim is narrower than either.

              §3.2 says "turn-granular". Measured, the transcript is written a content **block** at a time:
              3,415 of 3,416 assistant records in a real Claude Code file carry exactly one block, and
              lines inside a single turn advance as they are produced (thinking +0.00s, tool_use +1.42s,
              tool_result +1.57s; median intra-turn gap 1.4s). `claude-tail/normalize.ts` emits one event
              per block; `mirror/tail.ts` polls at `pollMs ?? 250`.

              But a block is **not** a paragraph, and the delay is **not** always small - the first
              rewrite of this bullet implied both. A `text` block is a whole message segment and can hold
              several paragraphs, and nothing is written until it is finished, so a long answer can leave
              chat empty for as long as that answer takes while the TUI streams it token by token. `250ms`
              is the *polling* cost on top, not the wait.

              So the claim is exactly this: the unit is a finished block, and the wait is however long the
              block takes. What is lost against `sdk` is token-level streaming.
            */}
            <li>{t("spawn.spawnModeChoice.costChatLag")}</li>
            {/*
              **This bullet said the opposite until remote approvals landed, and the history matters.**

              It used to read "No Allow / Deny prompt appears in CADRE … approval requests are never
              routed or escalated", and that was correct: `permission_request` was emitted by exactly
              two adapters (`claude/adapter.ts`, `codex-app-server/adapter.ts`), a PTY session's
              structure channel is the transcript tail, and `manager.ts` gates *both*
              `trackPendingRequest` and `scheduleEscalation` on that event — so 3c routing and 3e
              escalation were inert rather than degraded.

              What changed is a measurement, not an opinion (spike findings, 2026-08-11): Claude
              Code's `PreToolUse` hook fires in the interactive TUI, carries the same `tool_use_id`
              the SDK path keys on, blocks for 700s measured, and honours a deny even under
              `bypassPermissions`. `pty/approval-hook.ts` installs it per session, so the *same*
              `permission_request` is raised and everything keyed on it arms unchanged.

              So the cost this bullet now has to carry is the opposite one, and it is just as
              undiscoverable: the gate **denies on expiry**. That is deliberate (a gate that allowed
              on expiry is defeated by waiting), and it means an unattended terminal session now
              stops where it used to carry on. Ten minutes is `DEFAULT_APPROVAL_DEADLINE_MS`.

              Not stated on this control, because it is not a property of choosing a terminal: the
              matcher covers what writes, executes or reaches the network plus every MCP tool, and
              not `Read`/`Glob`/`Grep` — `PreToolUse` fires for those too, and gating them would put
              a remote round trip in front of every file the agent opens.
            */}
            <li>{t("spawn.spawnModeChoice.costApprovalDeadline")}</li>
            {/*
              Stated about the *terminal*, not about a control - and that phrasing has survived two
              rewrites of the surrounding surface. It used to read "The Permissions setting above no
              longer applies", naming a select that has since been deleted outright (it sent
              `--permission-mode prompt`, which the CLI refuses; the deleted `SpawnFlow` carried the
              measurement, and its doc comment is in the history of this file's sibling).

              The underlying fact is true and surface-independent: `PtyArgs` reads `sessionId`, `resume`,
              `forkSession`, `transcriptPath`, the executable path, `cliArgs` and `rawUnknownLines`.
              `permissionMode` is not among them and maps to no CLI flag, so whatever a caller sends is
              dropped and the CLI's own configuration decides. Saying that says everything a reader needs
              without asserting anything about a widget that may not be there.
            */}
            <li>{t("spawn.spawnModeChoice.costApprovalSettings")}</li>
          </ul>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{t("spawn.spawnModeChoice.chatOnly")}</p>
      )}
    </div>
  );
}

/** Ties a disabled Spawn button to the sentence that explains it. */
export const SPAWN_UNAVAILABLE_NOTE_ID = "spawn-vendor-unavailable";

/**
 * Why Spawn is disabled, said **at the button** rather than only above it.
 *
 * A disabled button carries no title, takes no hover and is out of the tab order, so a refusal with
 * no sentence beside it is indistinguishable from a broken dialog - and the reader's next move is to
 * click harder, restart the app, or file a bug about a control that is working exactly as intended.
 * `aria-describedby` from the button is what carries the same sentence to somebody who cannot see
 * it; the id is exported for that association rather than passed down, because the button lives on
 * the surface above.
 *
 * **Not `role="alert"`.** Nothing happened: this is the standing state of a machine that has not got
 * the CLI, present from the moment the dialog opens, and an assertive live region would interrupt a
 * screen reader mid-sentence to announce a condition that was already true.
 *
 * The machine is named when the caller knows its name, and that is not decoration - a spawn goes
 * onto a checkout's machine as readily as onto the local one, so "this machine" is wrong for
 * every relay target. (The interface note above still says "This machine"; it is #75's copy, it is
 * pinned by that PR's tests, and correcting it is a copy change for its own issue rather than a
 * rider on this one.)
 *
 * `detail` is the daemon's own resolution failure, verbatim - it names the executable it looked for
 * and the two fixes, which is strictly more than this client can reconstruct. Absent for a machine
 * reached over a relay, which carries `capabilities` and no `unavailable`, so the fallback says what
 * to do from facts the resolvers own instead of paraphrasing a search it did not perform.
 */
export function VendorUnavailableNote({
  vendor,
  machineName,
  detail,
  reasonShownAbove = false,
}: {
  vendor: Vendor;
  /** The target machine's roster name, or `undefined` when the caller has no row for it. */
  machineName?: string;
  detail?: string;
  /**
   * Whether the *why* is already on screen, in which case this note states only the consequence for
   * the button.
   *
   * **Set by looking at the first render, not by reasoning about it.** The `cli-missing` arm of
   * {@link SpawnModeChoice}'s note carries the same daemon sentence, and the first screenshot of
   * this control printed all five lines of it twice inside one small dialog - once under Interface
   * and once under Run in - which reads as a bug in the app rather than a problem with the machine.
   * The lead sentence stays either way: it is the one that explains the *button*, and it is not in
   * the note above.
   */
  reasonShownAbove?: boolean;
}) {
  const vendorName = VENDOR_LABELS[vendor] ?? vendor;
  const cli = VENDOR_CLI[vendor];
  return (
    <p
      id={SPAWN_UNAVAILABLE_NOTE_ID}
      role="note"
      aria-label="spawn unavailable, no usable cli"
      className="text-xs text-muted-foreground"
    >
      {machineName ?? "This machine"} cannot run {vendorName}, so this spawn would be refused.
      {reasonShownAbove ? null : (
        <>
          {" "}
          {detail ?? (
            <>
              CADRE found no usable <code>{cli?.exe ?? vendor}</code> executable on it: install{" "}
              {vendorName} there, or point <code>{cli?.env ?? "the path variable"}</code> at the
              executable.
            </>
          )}
        </>
      )}
    </p>
  );
}

/**
 * The one place an interface option's look is decided, shared by both entries so "selected" and
 * "unavailable" cannot drift apart between them.
 */
function optionClass(selected: boolean, disabled = false): string {
  if (selected) {
    return "h-control rounded-md bg-primary/10 px-2 text-xs font-medium text-foreground";
  }
  return disabled
    ? "h-control cursor-not-allowed rounded-md bg-accent px-2 text-xs text-muted-foreground opacity-50"
    // The hover has to step past the resting fill now that the idle option *has* one - `bg-accent`
    // hovering to `bg-accent` is the same colour twice.
    : "h-control rounded-md bg-accent px-2 text-xs text-muted-foreground hover:bg-[color-mix(in_srgb,var(--foreground)_14%,transparent)] hover:text-accent-foreground";
}
