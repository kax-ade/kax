import type { Vendor } from "@cadre/protocol";
import { RadioRow } from "./RadioRow.js";
import { TerminalSizeChoice, type TerminalSize } from "./terminalSize.js";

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
 * terminal - and the only way to a terminal was `EnterTerminalAction`, a T1 rebind that restarts the
 * agent. This is the same decision, taken at the one moment it costs nothing.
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
 * - `permissionMode` is not in `PtyArgs` and maps to no CLI flag, so wherever CADRE does send it (the
 *   checkout branch of `SpawnFlow`) it would silently stop being honoured;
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
 * The vendors that have a `pty` adapter, and why this is a constant rather than a query.
 *
 * **Claude only, and that is a design decision rather than a gap** (§5.3, measured against
 * `codex-cli 0.147.0`): a wrapper needs the native session id *before* the first byte, `claude` hands
 * it over with `--session-id`, and Codex has no equivalent for an interactive TUI - every channel that
 * looks like one is closed with evidence in that section. `packages/adapter/src/pty/adapter.ts`
 * declares `vendor = "claude"` and there is no second PTY adapter, so this list is the whole of it.
 *
 * It is a client-side constant because **nothing on the wire says which modes a machine can execute**:
 * `MachineInfo.capabilities` is a `Vendor[]`, not a `(vendor, mode)` set. So the *per-machine* half of
 * this question - a daemon whose `node-pty` failed to load registers no PTY adapter at all
 * (`cli/src/host.ts`) - is genuinely unknowable here, and is left to the daemon's own refusal
 * ("no adapter for vendor claude in mode pty (this daemon has: sdk)"), which `SpawnFailureNotice`
 * shows verbatim. Delete this list the day a `codex` PTY adapter lands, or the day the protocol
 * advertises modes.
 */
const TERMINAL_CAPABLE_VENDORS: readonly Vendor[] = ["claude"];

export function vendorSupportsTerminal(vendor: Vendor): boolean {
  return TERMINAL_CAPABLE_VENDORS.includes(vendor);
}

/**
 * What the spawn will actually ask for, given what the user picked and which vendor they picked it
 * for.
 *
 * A single derivation shared by the control and the caller, deliberately: the vendor can change after
 * the interface was chosen (both spawn surfaces let you pick `claude`, then `terminal`, then `codex`),
 * and correcting that in an effect would leave one render in which the radio and the outgoing `args`
 * disagree - which is the render the user clicks Spawn in.
 */
export function effectiveSpawnInterface(vendor: Vendor, chosen: SpawnInterface): SpawnInterface {
  return chosen === "terminal" && vendorSupportsTerminal(vendor) ? "terminal" : "chat";
}

/**
 * The same reconciliation for a whole **surface** rather than one vendor - what a control offering
 * several vendors at once has to agree on.
 *
 * `SessionSpawnControls` needs this and a keyed remount is not a substitute, which took a review to
 * see: its `spawnInterface` state lives in the *parent*, so keying the child radio group re-mounted a
 * stateless component and reset nothing. The result was a surface that disagreed with itself - the
 * group rendered `Chat` as checked (its own `supported` check said so) while the vendor buttons were
 * still handed `"terminal"` and disabled themselves over it. Deriving both from this one call is what
 * makes that impossible rather than merely unlikely.
 */
export function effectiveSpawnInterfaceFor(
  vendors: readonly Vendor[],
  chosen: SpawnInterface,
): SpawnInterface {
  return chosen === "terminal" && vendors.some(vendorSupportsTerminal) ? "terminal" : "chat";
}

/**
 * The `session.spawn` `args` this choice contributes - **nothing at all** for `chat`.
 *
 * Not `mode: "sdk"`: omitting the key is what every spawn sent before this control existed, and it is
 * the branch the daemon resolves with `registry.resolve(vendor, adapterId)` rather than
 * `resolveForMode`. Sending the mode explicitly would route the default path through code it has never
 * used, to express the same intent.
 *
 * `cols`/`rows` travel with `mode: "pty"` and only there - the daemon ignores them in every other mode
 * (§7.3), and a size on an `sdk` spawn would be a claim about a terminal that does not exist.
 */
export function spawnModeArgs(
  vendor: Vendor,
  chosen: SpawnInterface,
  size: TerminalSize,
): Record<string, unknown> {
  if (effectiveSpawnInterface(vendor, chosen) !== "terminal") return {};
  return { mode: "pty", cols: size.cols, rows: size.rows };
}

const VENDOR_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex" };

/** Ties the disabled Terminal option to the sentence that explains it. */
const UNSUPPORTED_NOTE_ID = "spawn-interface-terminal-unavailable";

/**
 * The two options, and the consequences of each, on the surface where a session is created.
 *
 * A radio group rather than a checkbox or a toggle: these are two ways to run the same conversation,
 * neither of them "on". Unlike `EnterTerminalAction` this needs no confirmation dialog - nothing is
 * running yet, so there is no process to restart and no consent to take. That asymmetry is the entire
 * point of choosing here.
 *
 * **`vendors`, plural, because the two spawn surfaces name the vendor at different times.** The dialog
 * has a vendor select above this control, so it passes exactly one; the sidebar's vendor *is* the
 * button you press, so it passes all of them and the choice cannot depend on a vendor that has not
 * been picked yet. Terminal is offered when any of them has a PTY adapter, and the sidebar disables
 * the buttons that do not - {@link effectiveSpawnInterface} is what makes that safe either way, since
 * it reconciles the choice against the vendor at the moment of the spawn rather than here.
 *
 * `size` is only rendered under `terminal`, and it is the *same* picker the rebind surfaces use
 * (§7.3): one list of presets, because size is a property of the binding either way and a second list
 * would be a second answer to a settled question.
 */
export function SpawnModeChoice({
  vendors,
  value,
  size,
  onChange,
  onSize,
}: {
  /** The vendors this surface can spawn. One when a select has already narrowed it, else all of them. */
  vendors: readonly Vendor[];
  value: SpawnInterface;
  size: TerminalSize;
  onChange: (next: SpawnInterface) => void;
  onSize: (next: TerminalSize) => void;
}) {
  const supported = vendors.some(vendorSupportsTerminal);
  const selected = value === "terminal" && supported;
  const unsupportedNames = vendors.filter((v) => !vendorSupportsTerminal(v)).map((v) => VENDOR_LABELS[v] ?? v);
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
        <p
          id={UNSUPPORTED_NOTE_ID}
          role="note"
          aria-label="terminal unavailable for vendor"
          className="text-[11px] text-muted-foreground"
        >
          Only Claude can run in a terminal. {unsupportedNames.join(" and ")} gives CADRE no way to tie
          its CLI to a known conversation, so CADRE cannot own its terminal.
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
              Stated about the *terminal*, not about a control - and that phrasing is the fix for a real
              inaccuracy. This bullet used to read "The Permissions setting above no longer applies",
              which was wrong on both callers: `SessionSpawnControls` has no Permissions control above it
              at all, and in `SpawnFlow` the non-checkout branch never sent `permissionMode` in the first
              place, so "no longer" described a change that had not happened.

              The underlying fact is true and surface-independent: `PtyArgs` reads `sessionId`, `resume`,
              `forkSession`, `transcriptPath`, the executable path, `cliArgs` and `rawUnknownLines`.
              `permissionMode` is not among them and maps to no CLI flag, so whatever a caller sends is
              dropped and the CLI's own configuration decides. Saying that says everything a reader needs
              without asserting anything about a widget that may not be there.
            */}
            <li>Approval settings come from the CLI&apos;s own configuration, not from CADRE.</li>
            {/*
              Only when the surface offers a vendor this choice does not apply to - the sidebar, whose
              vendor is the button you press. Said here rather than only at the button because this is
              where the choice was made.
            */}
            {unsupportedNames.length > 0 ? (
              <li>{unsupportedNames.join(" and ")} cannot run in a terminal, so this applies to Claude only.</li>
            ) : null}
          </ul>
          <div className="flex flex-col gap-1 pt-0.5">
            <span className="text-[11px] font-medium text-foreground">Terminal size</span>
            {/*
              No `current`: nothing is running, so no size is in effect yet. Fixed for the life of the
              binding once it is (§7.3) - changing it afterwards is the T1 restart
              `ChangeTerminalSizeAction` takes consent for.
            */}
            <TerminalSizeChoice value={size} onChange={onSize} />
          </div>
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
