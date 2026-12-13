import type { MessageKey } from "../../i18n/messageKey.js";

/**
 * Severity for the transcript's machinery rows — the one place that decides what is noise.
 *
 * # Why this is a table in the client and not a field on the wire
 *
 * A phase's severity is a **presentation policy, not a fact about the event**. No emitter can know
 * whether `away_summary` is worth a reader's attention, because the answer depends on who is
 * reading and what they set; and the phase set is open-ended by construction — every normalizer
 * turns a lifecycle frame it has no first-class event for into a status stamped with the vendor's
 * own name for it (`convert.ts`'s `saysOnlyItsName` records why). A `level` on the wire would have
 * to be stamped at some twenty-five emitters across five adapters and three languages, would still
 * need a fallback here for every archive written before it existed, and would still be guessing for
 * the vendor subtypes it cannot classify. So the table would exist either way, and this is it.
 *
 * The consequence worth having: because live sessions and archives decrypted in a browser tab both
 * land in `convert.ts`, this classifies **transcripts that were written before it was authored**.
 *
 * # The measurement behind the table
 *
 * Every phase below was counted over this machine's corpus — 496 Claude transcripts and 1,195 Codex
 * rollouts — by replaying the normalizer rules and applying the client's own filter. The counts are
 * in `docs/superpowers/specs/2026-09-04-transcript-log-levels-design.md`; the four that mattered
 * were `task_notification` (510), `interrupted` (205), `local_command_stdout` (107) and Codex
 * `compacted` (599). They are the reason the default sits where it does: at `info` those four are
 * all withheld, and they were 1,421 of the rows a reader had to scroll past.
 */

/**
 * The ladder, most severe first. **Order is the API**: {@link rank} is the index, so a row shows
 * when its own rank is less than or equal to the setting's.
 */
export const LOG_LEVELS = ["error", "warn", "info", "debug", "trace"] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

/**
 * What a reader sees before touching anything.
 *
 * `info` rather than `debug`: the complaint this ladder answers was noise, and the two tiers below
 * this one hold every row that was measured as noise. It is deliberately not `warn` — an
 * interruption, a compaction and a rebind are things that *happened to the conversation*, and a
 * reader who cannot see them is left wondering why the agent stopped.
 */
export const DEFAULT_LOG_LEVEL: LogLevel = "info";

/** Position on the ladder. 0 is `error`; a bigger number is quieter. */
export function rank(level: LogLevel): number {
  return LOG_LEVELS.indexOf(level);
}

/**
 * Whether a stored value is a level this build knows.
 *
 * Exported because the setting is a document on disk a person can edit (`~/.kax/gui/settings`),
 * and a bare string reaching {@link rank} would return `-1` — which compares as *more severe than
 * error* and would hide the entire transcript.
 */
export function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === "string" && (LOG_LEVELS as readonly string[]).includes(value);
}

/** Whether a row at `level` is shown when the reader has asked for `minimum`. */
export function showsAt(level: LogLevel, minimum: LogLevel): boolean {
  return rank(level) <= rank(minimum);
}

/**
 * Phases that are a failure, not a notice.
 *
 * `api_error` is the only member today and it arrives two ways: as a `system` record carrying
 * `level: "error"` — which `claude_tail::system_record` already promotes to an `error` event, so it
 * never reaches here — and as a bare subtype on a record that did not carry the level. The second
 * form is why this set is not empty.
 */
const ERROR_PHASES: ReadonlySet<string> = new Set(["api_error"]);

/**
 * Phases a reader needs to see even when they asked for less.
 *
 * `informational` is here despite the vendor's own word for it, and the word is the reason to check:
 * all four occurrences measured were a streaming or proxy failure being retried ("Streaming response
 * ended before any complete data was received. Retrying without streaming."). That is a warning
 * wearing a reassuring name.
 *
 * `rewound` is the reconstruction telling a reader that records it *already showed them* are no
 * longer part of the conversation (`claude_tail::thread`). Nothing else on screen retracts them, so
 * this is the only notice that the transcript above has changed meaning.
 */
const WARN_PHASES: ReadonlySet<string> = new Set([
  "wire_drift",
  "mcp_config_skipped",
  // The daemon gave this session no file-system write root, because its working directory is too
  // broad (`/`, the home directory, a system folder). A reader whose saves fail needs to know why.
  "fs_writes_disabled",
  // The folder this conversation ran in had been deleted (a removed worktree, most often), so the
  // daemon resumed it in the nearest folder that remains. Everything it does from here happens
  // there, which a reader has to be told rather than discover.
  "cwd_relocated",
  "rewound",
  "informational",
]);

/**
 * Phases that are events in the conversation's own life.
 *
 * Not a list of "things worth showing" — a list of things that **happened to this conversation**, as
 * opposed to things the machinery did while running it. A compaction changed what the model can
 * remember; an interruption is why it stopped; an exit is why nothing more will arrive. A reader who
 * sees none of those cannot account for the shape of what they are reading.
 */
const INFO_PHASES: ReadonlySet<string> = new Set([
  "interrupted",
  "compacted",
  "compact_summary",
  "compact_boundary",
  "scheduled_task_fire",
  "away_summary",
  "local_command",
  "exited",
]);

/**
 * Vendor machinery: real, dull, and previously the wall between a question and its answer.
 *
 * `claude` alone sends `init`, `hook_started` and `hook_response` on an ordinary turn and this repo
 * runs hooks, so the pairs arrive again and again; `thinking_tokens` was measured at five to nine
 * per turn. Codex's `item_completed` and `turn/started` are the same kind of traffic from the other
 * vendor.
 *
 * `subagent_start` / `subagent_end` are here rather than at `info` because their whole payload is a
 * raw agent id (`claude_tail::thread`'s lane name) — a reader cannot act on `ac56136c1a1f86095`, and
 * the `Agent` tool call that opened the lane is already in the transcript above it.
 */
const DEBUG_PHASES: ReadonlySet<string> = new Set([
  "init",
  "hook_started",
  "hook_response",
  "thinking_tokens",
  "item_completed",
  // A Codex command's own output and verdict (`codex_tail::normalize`), carried as evidence for
  // session commit/PR attribution. The command's tool row already shows it to a reader.
  "codex_command_completed",
  "turn/started",
  "thread/started",
  "subagent_start",
  "subagent_end",
  "capability",
  "approval",
  "mode",
  // The claude handshake's command list landing (`claude/adapter.rs`, `harvest_handshake`). It is an
  // event at all only so the daemon re-advertises `session.commands`; nothing on the row is for a
  // reader.
  "vendor_commands",
]);

/**
 * Raw payloads: the vendor's own bytes, kept reachable and never in the way.
 *
 * All but the last two are injection kinds `mirror::human_input` strips out of a user turn. When a turn
 * is injection end to end, `mirror::transcript::human_turn` reclassifies it to a status carrying
 * **the payload verbatim** — which is what made these the loudest rows on the screen and why they
 * sit at the bottom of the ladder rather than merely below `info`. `system_message` is Antigravity's
 * equivalent (`gemini_tail/normalize.rs`, carrying background-task notifications, subagent messages,
 * and system notices that the CLI hides by default). `turn/completed` is the last, and is here
 * because `codex_app_server::normalize` puts the entire notification params object in `detail`.
 *
 * **`interrupted` is the one injection kind that is not here**, and the asymmetry is the point: the
 * other six are context a vendor fed the model, while an interruption is a thing a *person did to
 * this conversation* and is why the turn above it stops mid-sentence. It sits at `info` with its
 * payload behind the disclosure, which is the whole shape this design is for — the event is worth a
 * row and its bytes are not worth the line.
 */
const TRACE_PHASES: ReadonlySet<string> = new Set([
  "system_reminder",
  "system_message",
  "task_notification",
  "local_command_caveat",
  "local_command_stdout",
  "agents_instructions",
  "human_side_conversation",
  "injected_input",
  "turn/completed",
]);

/**
 * The level a `vendor_version` report deserves, from its own verdict.
 *
 * Read off `drift` rather than fixed, because the four verdicts mean genuinely different things and
 * `version.rs` says so: `ahead` is "the expected state most of the time — vendors ship weekly and we
 * do not", so warning on it would open every session with a warning nobody can act on. `behind` is
 * the rare and interesting one ("a shape we model may not exist yet") and `unknown` is documented as
 * "deliberately not rendered as a reassuring default" — both are worth a reader's attention.
 */
function vendorVersionLevel(drift: unknown): LogLevel {
  return drift === "behind" || drift === "unknown" ? "warn" : "debug";
}

/**
 * Whether a status's `detail` is content rather than the appearance of it.
 *
 * Moved here from `convert.ts` because it is now what decides the **fallback level** rather than
 * whether to draw at all. A string that does not `trim()` is the case worth naming: it would print a
 * marker followed by three spaces, an empty row wearing a field that makes it look occupied.
 */
export function carriesDetail(detail: unknown): boolean {
  if (detail === undefined || detail === null) return false;
  return typeof detail === "string" ? detail.trim().length > 0 : true;
}

/**
 * The level of a status this build has never heard of — and the whole of the old
 * `saysOnlyItsName` rule, re-expressed rather than deleted.
 *
 * That rule asked "would this draw a marker and nothing else?" and suppressed it outright. The
 * insight was right and the mechanism was a cliff: a suppressed row is unreachable, and the rule had
 * to grow a `KEPT_BARE_PHASES` exception list the moment two bare phases turned out to matter.
 *
 * As a level it needs no exception list. A phase carrying something readable defaults to `info`,
 * because an emitter that attached words thought there was something to say; a bare one defaults to
 * `debug`, because a wire name on its own is machinery. Both are then *reachable* by lowering the
 * setting, which is what the suppression never allowed — and `exited` and `compact_summary` are
 * shown because of their level, not because they are on a list.
 */
function unlistedLevel(d: Record<string, unknown>): LogLevel {
  return carriesReadableContent(d) ? "info" : "debug";
}

/**
 * Whether a frame carries anything a human can read — `detail`, `reason` or `message`.
 *
 * **All three, and checking only `detail` was a regression against the rule this replaces.** The old
 * `saysOnlyItsName` tested `detail` *and* `reason`, so `{ phase: "future_phase", reason: "disk
 * full" }` was drawn; with `detail` alone it falls to `debug` and disappears at the shipped default,
 * which is the precise failure mode the fallback exists to prevent. `message` joins them because
 * `kax-acp` uses that name for the same thing and was already invisible for exactly this reason.
 *
 * Raised by an independent review, which is also where the third name came from.
 */
function carriesReadableContent(d: Record<string, unknown>): boolean {
  if (carriesDetail(d.detail)) return true;
  return (["reason", "message"] as const).some(
    (key) => typeof d[key] === "string" && (d[key] as string).trim().length > 0,
  );
}

/**
 * The level of one event.
 *
 * `kind` is the **wire** kind, and anything this does not recognise is `trace`: an event kind off
 * the wire that this build has no renderer for degrades to a raw payload row, which is exactly what
 * the ladder's bottom tier is for.
 */
export function levelOf(kind: string, d: Record<string, unknown>): LogLevel {
  switch (kind) {
    case "error":
      return "error";
    // Session events rather than machinery: a permission question, its answer, its withdrawal, and a
    // rebind are all things that happened to *this* conversation, and three of the four name a
    // person. See `INFO_PHASES` for the distinction they share.
    case "permission_request":
    case "approval_resolved":
    case "permission_withdrawn":
    case "binding_changed":
      return "info";
    case "status":
      return statusLevel(d);
    default:
      return "trace";
  }
}

function statusLevel(d: Record<string, unknown>): LogLevel {
  const phase = typeof d.phase === "string" ? d.phase : "";
  // **A failure outranks the degradation flag**, and the order is the whole of that claim: with the
  // `structured` test first, an `api_error` that happened to carry the flag would be filed `info`
  // and hidden from a reader who had asked for errors only. No emitter sends that pair today, which
  // is exactly why the ordering has to be right rather than incidental. (Raised by an independent
  // review.)
  if (ERROR_PHASES.has(phase)) return "error";
  // The degradation notice (#93) and its retraction, checked before the *remaining* phases because
  // both ride on `phase: "running"` and the flag is the whole message. A view that has gone blind is
  // a warning; a view that has recovered is news, not a warning.
  if (d.structured === false) return "warn";
  if (d.structured === true) return "info";
  if (phase === "vendor_version") return vendorVersionLevel(d.drift);
  // `running` carrying a reason and no `structured` flag is the terminal-died warning
  // (`pty/adapter.rs`): the reader is being told that nothing more can be read from this session and
  // that a message sent to it will be refused. It rendered as a bare `[status] running`.
  if (phase === "running" && typeof d.reason === "string" && d.reason.trim().length > 0) return "warn";
  if (WARN_PHASES.has(phase)) return "warn";
  if (INFO_PHASES.has(phase)) return "info";
  if (DEBUG_PHASES.has(phase)) return "debug";
  if (TRACE_PHASES.has(phase)) return "trace";
  return unlistedLevel(d);
}

/**
 * The prose a known phase is drawn as, or `undefined` to fall back to the wire name.
 *
 * # Why a label at all
 *
 * The row this ladder was built for was `[status] interrupted [Request interrupted by user]` — a
 * wire enum, followed by a marker that says the same thing again in the vendor's punctuation. The
 * phase name and the payload were *both* on the line and neither was written for a reader.
 *
 * A label fixes the first half and lets the payload move behind a disclosure, because once the row
 * says "Turn interrupted" there is nothing left on the line that the payload was needed to explain.
 * It is also the only way these rows can be translated: `BindingChangedPart` already made this
 * trade, and its comment is the precedent — "it is prose rather than a wire phase, which is what
 * lets it be translated at all".
 *
 * # Why only some phases
 *
 * Fifteen labels cover every phase measured in the corpus. The fallback is not a gap: for a subtype
 * no build has classified, the vendor's own name for it is **more** useful than an invented English
 * sentence, because it is the string a reader can search the vendor's own source for. So an
 * unlabelled phase is drawn verbatim and monospaced, and that is the honest rendering of it.
 */
const PHASE_LABELS: Readonly<Record<string, MessageKey>> = {
  interrupted: "session.transcript.log.interrupted",
  compacted: "session.transcript.log.compacted",
  compact_summary: "session.transcript.log.compactSummary",
  compact_boundary: "session.transcript.log.compactBoundary",
  away_summary: "session.transcript.log.awaySummary",
  scheduled_task_fire: "session.transcript.log.scheduledTask",
  local_command: "session.transcript.log.localCommand",
  local_command_stdout: "session.transcript.log.localCommandOutput",
  task_notification: "session.transcript.log.taskNotification",
  system_reminder: "session.transcript.log.systemReminder",
  system_message: "session.transcript.log.systemMessage",
  wire_drift: "session.transcript.log.wireDrift",
  mcp_config_skipped: "session.transcript.log.mcpSkipped",
  fs_writes_disabled: "session.transcript.log.fsWritesDisabled",
  cwd_relocated: "session.transcript.log.cwdRelocated",
  rewound: "session.transcript.log.rewound",
  exited: "session.transcript.log.exited",
  vendor_version: "session.transcript.log.vendorVersion",
  vendor_commands: "session.transcript.log.vendorCommands",
  api_error: "session.transcript.log.apiError",
  init: "session.transcript.log.init",
  thinking_tokens: "session.transcript.log.thinkingTokens",
  // An archive's portable transcript carried an event kind this build does not know (a namespaced
  // third-party one, or a core kind added later). The row's body names the provider and the kind and
  // holds a bounded preview; see `crypto/portable-transcript.ts`.
  portable_unknown_event: "session.transcript.log.portableUnknownEvent",
};

export function phaseLabelKey(phase: string): MessageKey | undefined {
  return PHASE_LABELS[phase];
}
