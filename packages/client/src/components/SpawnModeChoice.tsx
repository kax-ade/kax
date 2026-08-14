import {
  advertisesMode,
  TERMINAL_CAPABLE_VENDORS,
  type MachineCapability,
  type Vendor,
  type VendorUnavailable,
} from "@cadre/protocol";
import { RadioRow } from "./RadioRow.js";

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
 *   more - `SpawnFlow` explains why - but the asymmetry between the modes is unchanged.)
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

/**
 * Can this machine run this vendor in a terminal, and if not, which of the three reasons is it?
 *
 * `machine` is what the target machine advertised - the `daemon.info.result` fields for a local
 * daemon, the `MachineInfo` row for one reached over a relay - and `undefined` when it is not in the
 * roster at all.
 *
 * **The order of the branches is the claim.** `vendor` outranks `cli-missing` because a vendor with
 * no PTY adapter anywhere has a *permanent* answer, and "install the CLI and you get a terminal"
 * would be a promise this build cannot keep for it. `cli-missing` outranks `no-pty-adapter` because
 * a machine that cannot launch the CLI has not said anything about `node-pty` at all - its PTY
 * adapter is filtered out by the same probe that dropped the vendor from `capabilities`, so reading
 * that absence as a native-module failure is inventing a fault.
 */
export function terminalAvailability(
  machine: MachineAdvertisement | undefined,
  vendor: Vendor,
): TerminalAvailability {
  const vendorCould = TERMINAL_CAPABLE_VENDORS.includes(vendor);
  const adapters = machine?.adapters;
  // The daemon's own words when it sent them, because they name the executable it looked for and the
  // two fixes - which is strictly more than this client can reconstruct.
  const missing = machine?.unavailable?.find((entry) => entry.vendor === vendor);
  if (machine === undefined || adapters === undefined) {
    // Not advertised: fall back to the constant, and attribute a refusal to the vendor - which is the
    // only thing that is knowable here, and exactly what this surface said before the field existed.
    if (!vendorCould) return { supported: false, reason: "vendor" };
    /*
      ...except when the machine *named* this vendor as one it cannot launch, which is a statement
      rather than the silence the fallback exists for - and a shape that is easy to reach: the daemon
      omits `adapters` when the list is **empty** (`daemon.ts`: "an empty list is the absence of an
      advertisement, not an advertisement of absence"), so a machine with neither CLI installed sends
      no `adapters` at all and every vendor in `unavailable`. Read as silence, that machine was
      offered a terminal and found out from the spawn.
    */
    return missing === undefined
      ? { supported: true }
      : { supported: false, reason: "cli-missing", detail: missing.reason };
  }
  if (advertisesMode(adapters, vendor, "pty")) return { supported: true };
  if (!vendorCould) return { supported: false, reason: "vendor" };
  if (missing !== undefined) return { supported: false, reason: "cli-missing", detail: missing.reason };
  // ...and the same conclusion without the daemon's words, which is the relay case: `capabilities`
  // and `unavailable` partition the supported vendors daemon-side, so a vendor missing from the
  // first is one the machine cannot launch even where the second was not carried.
  if (!machine.capabilities.includes(vendor)) return { supported: false, reason: "cli-missing" };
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

const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

/**
 * What a vendor's CLI is called and how to point CADRE at it - the `cli-missing` sentence's fallback,
 * for the machines that send no `unavailable` of their own.
 *
 * The daemon's own message is better than this in every way when it exists (it knows the platform's
 * executable name and the exact search it did), so this is only ever the relay case's answer. Kept
 * to facts the resolvers own: `packages/adapter/src/claude/executable.ts` and
 * `codex-app-server/executable.ts` look for these executables and read these variables.
 */
const VENDOR_CLI: Record<string, { exe: string; env: string }> = {
  claude: { exe: "claude", env: "CADRE_CLAUDE_PATH" },
  codex: { exe: "codex", env: "CADRE_CODEX_PATH" },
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
 */
const UNAVAILABLE_LABELS: Record<TerminalUnavailableReason, string> = {
  vendor: "terminal unavailable for vendor",
  "cli-missing": "terminal unavailable, no usable cli",
  "no-pty-adapter": "terminal unavailable on machine",
};

/** Ties the disabled Terminal option to the sentence that explains it. */
const UNSUPPORTED_NOTE_ID = "spawn-interface-terminal-unavailable";

/**
 * The two options, and the consequences of each, on the surface where a session is created.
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
  const vendorName = VENDOR_LABELS[vendor] ?? vendor;
  const cli = VENDOR_CLI[vendor];
  return (
    <div className="flex flex-col gap-1">
      <RadioRow
        label="interface"
        onSelect={(id) => onChange(id === "terminal" ? "terminal" : "chat")}
        options={[
          { id: "chat", label: "Chat", selected: !selected, className: optionClass(!selected) },
          {
            id: "terminal",
            label: "Terminal + chat",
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
          reader somewhere else: at the product's boundary, at a package manager, or at a native
          module. A single sentence would be false to at least two of them - "Only Claude can run in
          a terminal" over a *Claude* spawn most obviously - and the wrong one of the three is worse
          than none, which is what this control shipped: it named `node-pty` for a machine that had
          simply never installed the CLI. `aria-label` follows the reason for the same purpose.
        */
        <p
          id={UNSUPPORTED_NOTE_ID}
          role="note"
          aria-label={UNAVAILABLE_LABELS[availability.reason ?? "vendor"]}
          className="text-[11px] text-muted-foreground"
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
              This machine cannot run {vendorName} at all - not in a terminal, and not in a chat.{" "}
              {availability.detail ?? (
                <>
                  CADRE found no usable <code>{cli?.exe ?? vendor}</code> executable on it: install{" "}
                  {vendorName} there, or point <code>{cli?.env ?? "the path variable"}</code> at the
                  executable.
                </>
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
            <>
              This machine can run {vendorName}, but not in a terminal: its daemon advertises no{" "}
              {vendorName} terminal adapter - usually because <code>node-pty</code> failed to load
              there. Another machine may still offer one.
            </>
          ) : (
            <>
              Only Claude can run in a terminal. {vendorName} gives CADRE no way to tie
              its CLI to a known conversation, so CADRE cannot own its terminal.
            </>
          )}
        </p>
      ) : selected ? (
        <div className="flex flex-col gap-1">
          <ul aria-label="terminal mode costs" className="list-disc space-y-0.5 pl-5 text-[11px] text-muted-foreground">
            <li>
              Chat and Terminal are both available from the start, and switching between them costs
              nothing - one agent process feeds both.
            </li>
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
            <li>
              Chat updates only when a whole block finishes - a message or a tool call, never part of one -
              so it can trail the terminal by however long that takes. The terminal streams as it types.
            </li>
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
            <li>
              Tool calls that write, run commands or reach the network wait for an Allow / Deny here,
              for up to ten minutes. Nobody answering means the call is refused, so a session left
              alone stops rather than carrying on.
            </li>
            {/*
              Stated about the *terminal*, not about a control - and that phrasing has survived two
              rewrites of the surrounding surface. It used to read "The Permissions setting above no
              longer applies", naming a select that has since been deleted outright (it sent
              `--permission-mode prompt`, which the CLI refuses; `SpawnFlow` carries the measurement).

              The underlying fact is true and surface-independent: `PtyArgs` reads `sessionId`, `resume`,
              `forkSession`, `transcriptPath`, the executable path, `cliArgs` and `rawUnknownLines`.
              `permissionMode` is not among them and maps to no CLI flag, so whatever a caller sends is
              dropped and the CLI's own configuration decides. Saying that says everything a reader needs
              without asserting anything about a widget that may not be there.
            */}
            <li>Approval settings come from the CLI&apos;s own configuration, not from CADRE.</li>
          </ul>
        </div>
      ) : (
        <p className="text-[11px] text-muted-foreground">
          Token-by-token chat with Allow / Deny prompts here, and no terminal. Adding one later
          restarts the agent.
        </p>
      )}
    </div>
  );
}

/**
 * The one place an interface option's look is decided, shared by both entries so "selected" and
 * "unavailable" cannot drift apart between them.
 */
function optionClass(selected: boolean, disabled = false): string {
  if (selected) {
    return "h-control rounded-md border border-primary bg-primary/10 px-2 text-xs font-medium text-foreground";
  }
  return disabled
    ? "h-control cursor-not-allowed rounded-md border border-border px-2 text-xs text-muted-foreground opacity-50"
    : "h-control rounded-md border border-border px-2 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground";
}
