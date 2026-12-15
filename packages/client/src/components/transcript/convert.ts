import { OUT_OF_BAND_SEQ, type MentionRef, type SessionEventMsg } from "@kax/protocol";
import type { ThreadMessageLike } from "@kax/assistant-ui-base/messages";
import type { MessageKey } from "../../i18n/messageKey.js";
import { isSubagentEvent } from "../../store/subagents.js";
import { commandInput, commandMetadata, linkCodexCommands, readCodexCommand, type CodexCommand } from "./codexCommands.js";
import { foldCodexCellWaits } from "./codexCellWaits.js";
import { planCodexProcessRows } from "./codexProcesses.js";
import { planAntigravityTaskResults, type AntigravityTaskResult } from "./agyTasks.js";
import {
  DEFAULT_LOG_LEVEL,
  levelOf,
  phaseLabelKey,
  showsAt,
  type LogLevel,
} from "./levels.js";

/**
 * Pure `SessionEventMsg[]` -> assistant-ui conversion (spec §8).
 *
 * Nothing here imports React, touches the DOM, or holds state between calls: the whole file is
 * one deterministic function over an event array so the edge cases (tool pairing, orphan results,
 * duplicate ids, id stability) can be tested with plain vitest. A later phase feeds the result to
 * `useExternalStoreRuntime`; that phase owns the rendering, this one owns the mapping.
 *
 * Deliberate behaviour changes against today's `TranscriptView`, none of them recoverable here:
 *
 * - **Tool results move to their call.** Folding *is* relocation: `[call, text, result]` renders as
 *   `[call-with-result, text]`. Today's transcript shows the result where it arrived.
 * - **Whitespace-only `assistant_text` disappears.** `fromThreadMessageLike` drops a text part
 *   whose text does not `trim()`; the current renderer emits a (blank) row for it.
 * - **Some events do not have their own row.** Reasoning is live activity only, and
 *   `plan` and `usage_update` each fold onto the turn's first one, because a plan and an occupancy
 *   reading are complete every time they are sent. So message count does not track event count -
 *   which `tool_result` folding already made true, and these make true per turn.
 * - **Every `data-*` part needs a renderer.** `log`, `plan` and `time-divider` carry no
 *   visible text of their own, and neither does `user_message` attribution: the phase that mounts
 *   this must register a component per `DATA_PART` entry and read `metadata.custom.author`, or those
 *   lines render as nothing.
 * - **Eight kinds share one row.** `status`, `error`, `transcript_line`, `permission_request`,
 *   `approval_resolved`, `permission_withdrawn`, `binding_changed` and an unrecognised wire kind all
 *   become a {@link KaxLogData} carrying a severity, and a row below the reader's level is not
 *   emitted at all. See {@link logRow} and `levels.ts`.
 */

/**
 * A tool result, folded onto its `tool-call` part by `toolCallId`.
 *
 * `toolName` is declared for shape-compatibility with the library's
 * `useExternalMessageConverter.Message` but is deliberately never emitted: `joinExternalMessages`
 * *throws* when a tool message's `toolName` differs from the name on the call it folds into, and
 * the call part already carries the name, so setting it buys nothing and risks a hard failure.
 */
export type ToolResultMessage = {
  role: "tool";
  toolCallId: string;
  toolName?: string;
  result: unknown;
  isError?: boolean;
};

export type ConverterMessage = ThreadMessageLike | ToolResultMessage;

/**
 * `data-*` part types. None of these has a first-class assistant-ui concept, so each becomes an
 * inert data part the renderer can style. The library strips the `data-` prefix, so a renderer
 * matches on the remainder (e.g. `kax-log`).
 *
 * **`log` is eight former entries.** `status`, `transcript_line`, `error`, `permission_request`,
 * `approval_resolved`, `permission_withdrawn`, `binding_changed` and `unknown` were eight part types
 * with eight near-identical renderers, and between them they carried five different marker
 * vocabularies (`[status]`, `[error]`, `[permission]`, `[withdrawn]`, and two with no marker at all)
 * for one kind of thing: an aside about the session rather than something a participant said. They
 * are one part with a severity now — which is what makes them filterable at all, since a reader
 * cannot be asked to opt out of eight part types one at a time.
 *
 * `plan` and `timeDivider` stay separate deliberately. A plan is the one payload a reader *scans* —
 * the marks have to align down the left edge, which a log line cannot do — and a divider reports no
 * event at all: it has no severity, so putting it on the ladder would mean choosing a tier at which
 * the transcript stops being able to orient a reader in time.
 */
export const DATA_PART = {
  log: "data-kax-log",
  timeDivider: "data-kax-time-divider",
  plan: "data-kax-plan",
} as const;

/**
 * One machinery row: a severity, a line, and the payload behind it.
 *
 * # Why the line is a catalog key and not a string
 *
 * This file is pure — no React, no i18n — so it cannot translate. It picks the *key* and the
 * interpolation values, and `LogPart` calls `t`. That split is what lets these rows be translated at
 * all, which is the trade `BindingChangedPart` already made and recorded: "it is prose rather than a
 * wire phase, which is what lets it be translated at all".
 *
 * `lines` is an array rather than one key because two of the rows are genuinely two sentences: a
 * rebind that gave something up appends `bindingLost`, and a translator needs each sentence whole
 * rather than assembled from interpolated fragments. One entry is the ordinary case.
 *
 * # Why `phase` is a fallback and not a label
 *
 * An empty `lines` means "draw `phase` verbatim". That is the honest rendering of a
 * vendor subtype no build has classified: the wire name is the string a reader can search the
 * vendor's own source for, and an invented English sentence would be worse than useless. See
 * `levels.ts`'s `phaseLabelKey`.
 *
 * # Why `body` is never on the line
 *
 * `detail` used to render inline whenever it was under 200 characters, and that is precisely the
 * mechanism that put `[status] interrupted [Request interrupted by user]` in front of a reader — a
 * wire enum followed by the same fact again in the vendor's punctuation. The payload is always
 * behind a collapsed disclosure now. Nothing is lost: it is on the wire, in the daemon and in the
 * archive either way, and one click reaches it. Session and compaction summaries are the exception:
 * their markdown body stays expanded, including when the round's intermediate work folds away.
 *
 * `body` is also where four payloads land that **no renderer has ever read** — `reason` (the pty
 * terminal-died warning, `vendor_version`), `message` (ACP `capability` and `approval`), and
 * `exitCode`/`stderr` on `exited`. Those were the mirror image of the noise problem: a marker with
 * its content dropped, which is defect #93 wearing three more hats. Having one shape is what gave
 * them somewhere to go.
 */
/**
 * One translated sentence in a log row.
 *
 * `keyValues` exists for one recurring shape: an interpolation slot whose *fallback* is itself
 * translatable. A `binding_changed` that named neither a model nor a mode has to read "Switched to a
 * new binding", and "a new binding" is prose — so the converter, which cannot translate, hands over
 * the key and the renderer resolves it before interpolating. Passing the English through `values`
 * would put an untranslated fragment inside a translated sentence, which is worse than either.
 */
export type LogLine = {
  key: MessageKey;
  values?: Record<string, string>;
  /**
   * Values that are themselves catalog keys, translated by the renderer before interpolation. A
   * `{ key, values }` entry is translated with its own values, which is how a name the converter
   * knows goes inside a phrase it cannot translate ("Ann (local, unverified)").
   */
  keyValues?: Record<string, KeyValue>;
};

/** One `keyValues` entry: a bare key, or a key with its own interpolation values. */
export type KeyValue = MessageKey | { key: MessageKey; values: Record<string, string> };

export type KaxLogData = {
  level: LogLevel;
  /** The wire kind that produced this. Read by `rounds.ts` and by tests; never drawn. */
  kind: string;
  /** Translated and joined by the renderer. Empty means draw {@link KaxLogData.phase}. */
  lines: readonly LogLine[];
  /** The vendor's own phase, for a status. Drawn verbatim when `lines` is empty. */
  phase?: string;
  /**
   * A sentence the emitter wrote for a reader, appended to the line rather than hidden behind it.
   *
   * **`reason` and `message` are prose; `detail` is a payload.** That is the whole distinction, and
   * it is why this field exists rather than everything going into {@link KaxLogData.body}: a
   * `detail` is the vendor's bytes and belongs one click away, while a `reason` is a sentence
   * somebody composed for exactly this moment — "this terminal's output stream ended and pid 8124
   * reported no exit; stop it and rebind" is not a payload to go looking in, it is the row.
   *
   * Only at `error` and `warn`. Lower down the same string is still carried, in `body`, because at
   * `debug` a paragraph per row is the wall this design removes; a warning is by definition the case
   * where interrupting the reader is the point.
   *
   * Never translated, and it cannot be: it arrives off the wire in whatever words the daemon or the
   * vendor chose. That is also why it is a separate field from `lines` — mixing an untranslatable
   * string into the translated sentence would leave a catalog key that is half prose.
   */
  note?: string;
  /** The whole payload, behind a collapsed disclosure. Absent when there is nothing more to show. */
  body?: string;
};

/**
 * A log row the converter is still holding open, so a later event of the same kind can rewrite it.
 *
 * Mutable where {@link KaxLogData} is not, because the fold edits the object *already pushed onto
 * `out`* — the same relocation `tool_result` performs onto its `tool_call` part, and safe for the
 * same reason: every message here is built fresh inside one `eventsToMessages` call, so nothing a
 * previous call (or `createMessageMemo`) still holds can be reached from it. Today's one user is
 * `usage_update`, which reports a level rather than an occurrence.
 */
type OpenLogRow = KaxLogData & { lines: LogLine[] };

/**
 * A centred time separator above a **human turn**.
 *
 * **An instant and a flag, never words.** Formatting one needs the reader's locale *and* their
 * timezone, and neither belongs in the message stream: the converter is shared by everything that
 * renders a transcript, including an archive decrypted in a browser thousands of miles from where
 * it was written, and two readers must be able to get different dividers out of identical bytes.
 * `TimeDividerPart` is what turns this into "14:32" or "Sep 27, 14:32".
 *
 * `dayChanged` is carried rather than re-derived because the *decision* was made here, against the
 * message before this one, and the renderer cannot see that message. Without it the renderer would
 * have to guess from `at` alone whether the day was the trigger, and a divider drawn an hour after
 * the previous message on the same day would print a date it was never asked to print.
 */
export type KaxTimeDividerData = {
  /** The `ts` of the user message this divider sits above — when that turn began. */
  at: string;
  /**
   * True when the calendar day changed; false for a long gap within one day.
   *
   * Read by the tests that pin *where* a divider goes, and by nothing in the product: which words a
   * divider puts on screen is decided at render, against the reader's clock and timezone. See
   * `TimeDividerPart`.
   */
  dayChanged: boolean;
};


/**
 * How long a silence has to be before a transcript admits to it, in ms.
 *
 * **An hour, where a messaging app would use half of one, and the difference is what a turn is
 * here.** In a chat app the gap between two messages is a person deciding when to reply, and thirty
 * minutes of that is already unusual. In KAX it is very often an agent *working* — a build, a full
 * test run, a permission prompt nobody has answered — and those pass thirty minutes routinely inside
 * one turn. Set that low and the divider starts appearing in the middle of turns, which is precisely
 * the boundary it exists to distinguish itself from. An hour is longer than anything a single turn
 * does unattended, so a gap that wide really is somebody having left and come back.
 *
 * Exported so the test names the same number the converter uses; a second copy is a second thing to
 * drift.
 */
export const TIME_DIVIDER_GAP_MS = 60 * 60_000;

/**
 * One task in the agent's plan (protocol `PlanEntry`).
 *
 * `status` and `priority` are typed as bare strings rather than as the protocol's unions on
 * purpose: both are `openEnum`s on the wire, so a member this build has never heard of is an
 * *expected* value and not a violation. A renderer must therefore degrade on an unknown one rather
 * than switch exhaustively over three.
 */
export type KaxPlanEntry = { content: string; status: string; priority: string };
/** A whole plan. Always complete - see the `plan` case for why it replaces rather than appends. */
export type KaxPlanData = { entries: KaxPlanEntry[] };

/**
 * The `status.phase` reasoning is filed under.
 *
 * Named because it is the wire value `thinkingPiece` matches on: `claude_tail`/`codex_tail` have
 * emitted `status { phase: "thinking", detail }` for a thinking block since the mirror shipped,
 * and that status is what folds into the collapsible block `agent_thought_chunk` also feeds.
 */
export const THINKING_PHASE = "thinking";

/**
 * The `status.phase` claude stamps on the end of a turn, and the one row this converter draws
 * nothing for. Named beside `THINKING_PHASE` for the same reason: it is a wire value two places
 * match on, and a bare string in the switch is a value nobody can find again.
 */
export const RESULT_PHASE = "result";

/**
 * The `status.phase` that means *"still thinking"* with no words attached yet.
 *
 * `claude` streams `system { subtype: "thinking_tokens" }` while it reasons - a running token
 * estimate and nothing else - and the adapter passes every system subtype through as a phase. Five
 * to nine of them per turn were measured in the deleted `kax-claude-sdk`'s recorded fixtures, so left alone
 * they are five to nine `[status] thinking_tokens` rows in the chat: the wall this view was cleaned
 * up to remove, arriving from the one code path the clean-up never covered.
 *
 * They are not noise, though, they are *early*: they land before the `thinking` block does, which
 * makes them the only thing that can say "thinking" during the pause before the model has produced
 * a sentence to quote. So {@link isThinkingHeartbeat} hands them to the activity line, which already
 * distinguishes `Thinking…` from `Thinking… <words>`, while the chat files them at `debug` - by the
 * general ladder in `levels.ts` rather than by a clause about this phase.
 */
export const THINKING_HEARTBEAT_PHASE = "thinking_tokens";

/** Author of a `user_message`; multi-human attribution has no first-class concept (§8.1). */
export type KaxAuthor = { userId: string; name: string };

/**
 * The plugin that composed a turn, as a reader sees it — see `UserMessageData.pluginOrigin`.
 *
 * A named shape rather than the raw event data: what reaches a renderer is what this file decided to
 * expose, so a field added to the wire next year cannot appear in the UI by default.
 */
export type KaxPluginOrigin = { pluginId: string; contributionId?: string; name?: string };

/** Keep attribution independent of the React message model for native readers. */
export function turnOrigin(d: Record<string, unknown>) {
  const custom: { automationOrigin?: string; pluginOrigin?: KaxPluginOrigin } = {};
  const origin = typeof d.origin === "string" && d.origin.length > 0 ? d.origin.slice(0, 64) : undefined;
  if (origin !== undefined) custom.automationOrigin = origin;
  if (origin === "plugin") {
    const p = (d.pluginOrigin ?? undefined) as { pluginId?: unknown; contributionId?: unknown; name?: unknown } | undefined;
    // A malformed identity is dropped, not invented: the class above still says a machine
    // composed this, which is the honest reading of an event whose identity cannot be read.
    if (p !== null && typeof p === "object" && typeof p.pluginId === "string" && p.pluginId.length > 0) {
      custom.pluginOrigin = {
        pluginId: p.pluginId,
        ...(typeof p.contributionId === "string" ? { contributionId: p.contributionId } : {}),
        // A name the manifest gave itself, and not verified anywhere. Bounded here so a
        // hostile manifest cannot make one row taller than the window.
        ...(typeof p.name === "string" && p.name.length > 0 ? { name: p.name.slice(0, 100) } : {}),
      } satisfies KaxPluginOrigin;
    }
  }
  return custom;
}

/**
 * How long the round this prompt opened has been going, as the two instants it spans.
 *
 * # Why it hangs off the **prompt** and not off the agent's messages
 *
 * The obvious place for "when did this end" is the last message of the round, and it does not work:
 * `joinExternalMessages` folds a contiguous run of agent output into one message and only the
 * *first* one's metadata survives, so a stamp put there would report the moment the agent started
 * replying as the moment it finished. A `user_message` is never merged into anything — the fold
 * flushes on a user role — so this is the one message in a round whose metadata is safe to read
 * back. `convert.test.ts` pins that through the library's own conversion rather than trusting it.
 *
 * # Why the converter computes it rather than the renderer
 *
 * The span has to cover events that render **nothing**: a dropped end-of-turn `result` status, a
 * thinking heartbeat, a status that says only its own name. Those are time the round spent, and the
 * renderer cannot see them at all — it sees messages, and there are fewer of those than events by
 * design (see the notes at the top of this file). A duration derived from the messages would under-
 * report every round whose last act left no row.
 *
 * # What `endedAt` means while the round is still running
 *
 * The last thing that has happened *so far*, which is why a live round's readout does not use it:
 * `Round.tsx` counts from `startedAt` against the wall clock while a round is running, and switches
 * to this pair only once it has stopped. Equal to `startedAt` for a prompt nothing has answered yet.
 */
export type KaxRoundSpan = {
  /** The prompt's own instant — when the round began. */
  startedAt: string;
  /**
   * Where the prompt's `user_message` sits in the events this conversion read, so something else
   * reading the same array (`diff/fileEdits.ts`, for the turn card) can name the same turn without
   * joining on tool calls the transcript window may not have mounted. Optional: absent from older
   * archives' shape and meaningless across two different arrays.
   */
  promptIndex?: number;
  /** The last in-band instant in the round. Equal to `startedAt` until something answers. */
  endedAt: string;
  /** Codex's measured turn duration, when available. */
  durationMs?: number;
  /**
   * How the round *ended*, as one of three words — or absent when nothing said.
   *
   * **Not derived from the tool calls, and that is the whole point of it.** The header used to say
   * "something failed" whenever any call in the round came back an error, which is a claim about a
   * step rather than about the round: an agent that greps a missing path, notices, and finishes the
   * job ends `done`, and labelling that round a failure taught readers to ignore the label. The
   * round's real outcome is on the wire and always was — `state_update { state: "idle", stopReason }`
   * — so this carries the daemon's word instead of the renderer's inference.
   *
   * Mapped rather than passed through, because {@link StopReason} is nine values and a header row is
   * not where a reader learns the difference between `max_tokens` and `end_turn`. The three that
   * survive are the three a reader acts on differently: the work finished, somebody stopped it, or it
   * broke. See `roundOutcomeOf`.
   *
   * Absent for a round still running, and for any transcript whose events carry no lifecycle edge —
   * an older archive, a mirror that never saw one. Saying nothing is the honest answer there, and
   * `Round.failed` still colours those rounds the way it always did.
   */
  outcome?: KaxRoundOutcome;
};

/**
 * {@link KaxRoundSpan.outcome}. Three words, from nine {@link StopReason}s — plus `unknown`.
 *
 * **`unknown` is not a fourth word; it is the absence of one with a fact attached.** A round the
 * session reported an unrecognised reason for and a round with no lifecycle edge at all are
 * different: in the first we know the round *ended*, we simply cannot name how. That difference
 * decides whether the renderer may fall back to inferring failure from the tool calls — see
 * `roundBroke`. Collapsing the two would put a red round on screen because one grep missed, in
 * exactly the case the outcome exists to stop.
 *
 * Reachable only from a daemon speaking a `StopReason` newer than this build, which is what an open
 * enum is for.
 */
export type KaxRoundOutcome = "done" | "cancelled" | "failed" | "unknown";

/**
 * Which of the three words a wire {@link StopReason} is.
 *
 * `refusal` counts as **done**: the agent declined and the turn ended cleanly, which is a result and
 * not a fault. `max_tokens` and `max_turn_requests` likewise — the turn hit a ceiling and stopped,
 * with everything it produced intact.
 *
 * `_exited`, `_stopped` and `_rebound` are **cancelled** rather than failed: in all three the work
 * stopped because something outside the turn ended it, which is what "cancelled" says. Only `_error`
 * is the agent reporting that it broke.
 *
 * Open enum, so an unrecognised reason yields `"unknown"` rather than a word this build invented for
 * a state it has never heard of. `undefined` is reserved for "there was no reason to read" — see
 * {@link KaxRoundOutcome} for why the two must not collapse.
 */
export function roundOutcomeOf(stopReason: string | undefined): KaxRoundOutcome | undefined {
  if (stopReason === undefined || stopReason.length === 0) return undefined;
  switch (stopReason) {
    case "end_turn":
    case "max_tokens":
    case "max_turn_requests":
    case "refusal":
      return "done";
    case "cancelled":
    case "_exited":
    case "_stopped":
    case "_rebound":
      return "cancelled";
    case "_error":
      return "failed";
    default:
      return "unknown";
  }
}

/**
 * What the model actually received, when that differs from what the person typed.
 *
 * The bubble shows the human's words; this is what sits behind the disclosure beside it. Both
 * halves matter: attributing an injected payload to a person is wrong, and hiding what an agent
 * was given makes it undebuggable.
 */
export type KaxSentPayload = { fullText: string; injected: { kind: string; chars: number }[] };

/**
 * The people a turn named, when it named any — and therefore whether the agent ever saw it.
 *
 * Not a rendering hint. A turn carrying these was **held**: logged for the humans and deliberately
 * never handed to the model, so a bubble that draws it like every other turn tells the reader the
 * agent knows something it does not.
 */
export type KaxMentions = MentionRef[];

/**
 * An image or file a turn or a tool result carried that its event did not: what an archive's
 * portable transcript adds (`crypto/portable-transcript.ts`, `PortableAttachment`) — a pasted
 * image, a tool's screenshot, a generated picture. Exactly one of `base64` and `missing` is set:
 * the bytes, or why the archive does not hold them.
 *
 * A named shape like the rest of this file's, read through {@link attachmentsOf}, so a malformed
 * entry is dropped here rather than reaching a renderer.
 */
export type KaxAttachment = {
  /** The bytes' SHA-256 when the archive saw them: stable, so it is what a renderer keys on. */
  readonly id?: string;
  readonly mediaType: string;
  readonly name?: string;
  readonly size?: number;
  readonly base64?: string;
  readonly path?: string;
  readonly missing?: string;
};

/** `data.attachments`, keeping only well-formed entries; `undefined` when none are. */
export function attachmentsOf(d: Record<string, unknown>): readonly KaxAttachment[] | undefined {
  const raw = d["attachments"];
  if (!Array.isArray(raw)) return undefined;
  const out: KaxAttachment[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) continue;
    const a = entry as Record<string, unknown>;
    if (typeof a["mediaType"] !== "string" || a["mediaType"].length === 0) continue;
    const base64 = typeof a["base64"] === "string" ? a["base64"] : undefined;
    const path = typeof a["path"] === "string" && a["path"].length > 0 && a["path"].length <= 4096
      ? a["path"] : undefined;
    const missing = typeof a["missing"] === "string" && a["missing"].length > 0 ? a["missing"].slice(0, 32) : undefined;
    if ([base64, missing, path].filter((value) => value !== undefined).length !== 1) continue;
    out.push({
      ...(typeof a["id"] === "string" && /^[0-9a-f]{64}$/.test(a["id"]) ? { id: a["id"] } : {}),
      mediaType: a["mediaType"].slice(0, 100),
      ...(typeof a["name"] === "string" && a["name"].length > 0 ? { name: a["name"].slice(0, 200) } : {}),
      ...(typeof a["size"] === "number" && Number.isFinite(a["size"]) && a["size"] >= 0 ? { size: a["size"] } : {}),
      ...(path !== undefined ? { path } : base64 === undefined ? { missing: missing as string } : { base64 }),
    });
  }
  return out.length > 0 ? out : undefined;
}

/** `toolName` for a tool result whose `tool_call` never arrived - the name is genuinely unknown. */
export const UNKNOWN_TOOL_NAME = "unknown";

/** Marks a synthesized call part that exists only to carry an orphaned result. */
const ORPHAN_METADATA = { kax: { orphanResult: true } };

type ToolCallPartDraft = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  argsText: string;
  result?: unknown;
  isError?: boolean;
  providerMetadata?: {
    readonly [provider: string]: { readonly [key: string]: boolean | number | string | readonly number[] | readonly CodexCommand[] | readonly KaxAttachment[] };
  };
};

/**
 * Stamp how a call ended onto its part, for the row's footer (`tool-kind.ts`'s `toolCallMeta`).
 *
 * `exitCode` and `durationMs` come off the wire when the adapter carried them (the Codex app-server's
 * `commandExecution` has both); `elapsedMs` is the gap between the call's and the result's
 * event stamps, which is real for a live session and a replayed log alike. A gap that comes out
 * negative — a result inserted ahead of its call — is not a duration and is dropped.
 */
function stampOutcome(
  part: ToolCallPartDraft,
  d: Record<string, unknown>,
  callTs: string | undefined,
  resultTs: string,
  nativeOutput = false,
): void {
  const meta: Record<string, NonNullable<ToolCallPartDraft["providerMetadata"]>[string][string]> = {
    ...(part.providerMetadata?.["kax"] ?? {}),
  };
  if (nativeOutput) meta["nativeOutput"] = true;
  if (typeof d["exitCode"] === "number" && Number.isInteger(d["exitCode"])) meta["exitCode"] = d["exitCode"];
  // A screenshot or generated picture an archive carried beside the result; `turnImages` draws it.
  const attachments = attachmentsOf(d);
  if (attachments !== undefined) meta["attachments"] = attachments;
  const wire = d["durationMs"];
  if (typeof wire === "number" && Number.isFinite(wire) && wire >= 0) meta["durationMs"] = wire;
  // The stamp gap is kept apart from the vendor's own figure: it is an estimate (it includes delivery),
  // so a wall time the vendor printed in the output outranks it. See `toolOutcome`.
  const gap = callTs === undefined ? Number.NaN : Date.parse(resultTs) - Date.parse(callTs);
  if (Number.isFinite(gap) && gap > 0) meta["elapsedMs"] = gap;
  if (Object.keys(meta).length > 0) part.providerMetadata = { ...part.providerMetadata, kax: meta };
}

type CallRecord = {
  /** Uniquified id actually emitted; equals the wire id unless that id was already taken. */
  toolCallId: string;
  /** The emitted part, once the `tool_call` event has been walked. */
  part?: ToolCallPartDraft;
  /** Which assistant run the call was emitted into; -1 until emitted. */
  runId: number;
  /** A result already paired with this call. */
  consumed: boolean;
  /** A result that arrived *before* its call, applied when the call is emitted. */
  pendingResult?: { result: unknown; isError: boolean; data: Record<string, unknown>; ts: string; nativeOutput?: boolean };
  /** The `tool_call` event's stamp, for the duration `stampOutcome` works out. */
  callTs?: string;
  /** Paired and correlated as usual, but never rendered. See {@link HIDDEN_TOOLS}. */
  hidden?: boolean;
};

/**
 * Tool calls that are correlated but not drawn, because something else already draws them better.
 *
 * `TodoWrite` (Claude) and `update_steps` (Antigravity) are the whole list: the adapter emits a
 * `plan` event beside the call (`claude/normalize.rs`, `gemini_tail/normalize.rs`), `PlanPart`
 * renders that as a checklist, and the raw call would put the same steps on screen a second time
 * as a wall of JSON.
 *
 * Suppression is **rendering-only** — the call keeps its record, its id and its result, so the
 * pairing in `takeCall` is unchanged and a future tool that reads the transcript sees what really
 * happened. Dropping the events in pass 1 instead would let an unrelated id-less result pair with
 * the wrong call.
 *
 * **Conditional on the replacement actually existing.** Hiding a checklist call unconditionally
 * would delete the list rather than redraw it in the two cases where no `plan` was emitted beside
 * it: a daemon older than that emitter (skew is the documented contract for every additive change),
 * and a malformed payload the normalizer declines to promote rather than publish as an empty plan.
 * So a call is hidden only when its *own* promotion arrived — see {@link promotedTodoWrites}.
 */
const HIDDEN_TOOLS = new Set(["TodoWrite", "update_steps"]);

/**
 * The indices of the `TodoWrite` calls a `plan` event was emitted for.
 *
 * The normalizer emits the promotion immediately after the call it came from, so the pairing is
 * "the next `plan` after this call, before the next `TodoWrite`". Position rather than adjacency
 * because the daemon numbers the two events independently and nothing on the wire promises they
 * stay adjacent, but *per call* rather than one cutoff over the array: with a single "is there a
 * later plan anywhere" test, one successful promotion late in a session retroactively hides every
 * earlier call whose own promotion failed, taking those lists off the screen with nothing put in
 * their place — which is the exact case this suppression exists to avoid.
 *
 * A `plan` with no pending call before it — the ACP path, where the vendor emits plans of its own —
 * promotes nothing and is simply drawn.
 */
function promotedTodoWrites(events: readonly SessionEventMsg[]): Set<number> {
  const promoted = new Set<number>();
  let pending: number | undefined;
  events.forEach((event, index) => {
    const kind = event.event.kind;
    if (kind === "plan") {
      if (pending !== undefined) promoted.add(pending);
      pending = undefined;
      return;
    }
    if (kind !== "tool_call") return;
    const name = dataOf(event).name;
    // A newer call supersedes an older one still waiting: the older one never got its plan.
    if (typeof name === "string" && HIDDEN_TOOLS.has(name)) pending = index;
  });
  return promoted;
}

/**
 * The tools a code-mode cell may call and still be hidden: each one, when it runs, leaves an item
 * the normalizer draws as a row of its own (`fileChange`, `commandExecution`, `view_image`).
 */
const ITEM_TOOLS = new Set(["apply_patch", "exec_command", "view_image"]);

/**
 * The indices of the Codex code-mode `exec` cells that are drawn by their tools instead.
 *
 * A current Codex runs `apply_patch`, `exec_command` and `view_image` inside one JavaScript cell, and
 * the rollout records the cell as an `exec` call *and* each tool that ran in it as an item, which the
 * normalizer turns into a row of its own (`codex_tail/items.rs`). A live session draws only the
 * items — the app-server sends no event for the cell — so drawing the cell as well put a "Used exec"
 * row beside every edit in a mirrored or archived session, and nowhere in a live one.
 *
 * **Decided per cell, from the cell alone**, never by which items arrive near it. A command's item
 * is written when the *command* ends, which is often after its cell's output or inside a later cell
 * (a long build started in one and polled with `write_stdin` from the next) — measured over a real
 * rollout, so timing cannot say which cell an item belongs to. Instead a cell is hidden only when
 * all of these hold, and a cell that misses any of them stays drawn — it may be the only trace:
 *
 * - **every tool its script calls leaves a row** ({@link ITEM_TOOLS}), read as `tools.<name>(`
 *   calls. A script that names `tools` any other way (`const t = tools`) could call anything through
 *   the alias, so it is never hidden. A cell that polls (`write_stdin`), sleeps or calls anything
 *   else is the only place that call is drawn;
 * - **it says it completed.** A failed cell (a patch that did not verify, a thrown error) or a
 *   yielded one (`Script running with cell ID …`) is the only place that is said;
 * - **every command it started is shown to have exited**: one `"exit_code"` in its output per
 *   `exec_command` call, and no `"session_id"` (a command it returned from while still running). A
 *   command's own row arrives only when it ends, and never for one that is killed, so a cell that
 *   printed just `.output` cannot show the command finished and is kept.
 *
 * Measured over 8,807 real cells on 2026-10-13: 3,304 hidden. Every rule here errs towards keeping a
 * cell, because a kept cell costs one redundant row and a wrongly hidden one loses the only record. Results pair with calls **earliest-unanswered-first**, as the transcript pairs them, so a reused
 * id cannot hide the wrong cell.
 */
function drawnExecCells(events: readonly SessionEventMsg[], outputs: ReadonlyMap<number, string>): Set<number> {
  const drawn = new Set<number>();
  // Every call under each id, in order; `undefined` for one that is not an eligible cell, so a result
  // still consumes its turn in the queue.
  const queues = new Map<string, ({ index: number; commands: number | undefined } | undefined)[]>();
  events.forEach((event, index) => {
    const kind = event.event.kind;
    if (kind !== "tool_call" && kind !== "tool_result") return;
    const data = dataOf(event);
    const id = rawToolCallId(data);
    if (id === undefined) return;
    if (kind === "tool_call") {
      const cell = data.name === "exec" || data.name === "functions.exec";
      const tools = cell ? itemToolCalls(data.input) : undefined;
      const entry = cell ? { index, commands: tools?.filter((tool) => tool === "exec_command").length } : undefined;
      const queue = queues.get(id);
      if (queue) queue.push(entry);
      else queues.set(id, [entry]);
      return;
    }
    const cell = queues.get(id)?.shift();
    if (!cell || data.isError === true || data.attachments !== undefined) return;
    const output = outputs.get(index) ?? data.output;
    if (typeof output !== "string") return;
    if (/^Script running with cell ID \S+\r?\n/u.test(output) && cell.commands !== undefined) {
      drawn.add(cell.index);
      return;
    }
    if (cell.commands === undefined || !/^Script completed\r?\n/u.test(output)) return;
    if (LEFT_RUNNING.test(output)) return;
    if (exitedCommands(output) < cell.commands) return;
    drawn.add(cell.index);
  });
  // Pending wrappers have no visible outcome; their native tools can still render independently.
  for (const queue of queues.values()) for (const cell of queue) if (cell) drawn.add(cell.index);
  return drawn;
}

/** A command the cell returned from while it was still running. 1,853 of 17,538 in a real sample. */
const LEFT_RUNNING = /"session_id"\s*:/u;

/**
 * How many of the output's lines are an `exec_command` sub-result saying its command exited: a JSON
 * object carrying the tool's own `chunk_id` and an integer `exit_code`. Anything the script printed
 * itself (`text({exit_code: 0})`) lacks the `chunk_id`, so it cannot stand in for a command's exit.
 */
function exitedCommands(output: string): number {
  let count = 0;
  for (const line of output.split(/\r?\n/u)) {
    if (!line.startsWith("{")) continue;
    try {
      const value = JSON.parse(line) as Record<string, unknown>;
      if (typeof value.chunk_id === "string" && Number.isInteger(value.exit_code)) count += 1;
    } catch {
      // Not a sub-result.
    }
  }
  return count;
}

/** Comments and string literals out of a script, so a tool named in either is not read as a call. */
function codeOnly(script: string): string {
  return script.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/gu, (match) =>
    match.startsWith("/") ? " " : '""',
  );
}

/**
 * The tools a cell's script calls, when every one is in {@link ITEM_TOOLS} and there is at least one;
 * otherwise `undefined`. A bare `tools` (an alias, a spread, `Object.keys(tools)`) disqualifies it,
 * and so does a loop around `exec_command`: one call site could then start any number of commands,
 * and the count of exits this checks against would be a guess.
 */
function itemToolCalls(input: unknown): string[] | undefined {
  const raw = typeof input === "object" && input !== null ? (input as { input?: unknown }).input : undefined;
  if (typeof raw !== "string") return undefined;
  const body = codeOnly(raw);
  if (/\btools\b(?!\s*\.)/u.test(body)) return undefined;
  if (/\btools\s*\.\s*exec_command\b/u.test(body) && /\b(?:for|while|do)\b|\.(?:map|forEach|flatMap|reduce)\s*\(|Promise\s*\./u.test(body)) {
    return undefined;
  }
  const named = [...body.matchAll(/\btools\s*\.\s*([A-Za-z_]\w*)/gu)].map((match) => match[1]!);
  const called = [...body.matchAll(/\btools\s*\.\s*([A-Za-z_]\w*)\s*\(/gu)].map((match) => match[1]!);
  // A tool named but not called (`tools.write_stdin.bind(…)`, a reference passed on) is not provably
  // one of ours, so it counts against the cell too.
  if (called.length === 0 || named.length !== called.length) return undefined;
  return called.every((tool) => ITEM_TOOLS.has(tool)) ? called : undefined;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const { data } = event.event;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

/** Adapters emit `toolCallId`; older fixtures use `id`. Both are accepted (§8.1). */
function rawToolCallId(d: Record<string, unknown>): string | undefined {
  const raw = d.toolCallId ?? d.id;
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  return raw;
}

/**
 * `joinExternalMessages` merges two `tool-call` parts that share a `toolCallId` inside one
 * assistant run - a second call with a repeated id would silently overwrite the first and its
 * result. So every emitted id is unique. The *first* use keeps the wire id verbatim, because that
 * id is also the approval `requestId` on Claude and correlating the two is worth preserving.
 *
 * Which duplicate keeps the bare id therefore depends on array order, so inserting a late,
 * lower-`seq` call that *repeats* an id already in the transcript re-suffixes the other one.
 * Accepted: duplicate wire ids are already a protocol violation, `toolCallId` is not a React key,
 * and the alternative (suffixing every id) would break the requestId correlation for every call.
 */
export function uniqueToolCallId(preferred: string, seq: number, used: Set<string>): string {
  let candidate = used.has(preferred) ? `${preferred}#${seq}` : preferred;
  let n = 2;
  while (used.has(candidate)) candidate = `${preferred}#${seq}~${n++}`;
  used.add(candidate);
  return candidate;
}

/**
 * `${sessionId}:${seq}:${partIndex}`.
 *
 * The library's fallback id is the *array index*, and the store's `insertBySeq` sorts by `seq`, so
 * a late-arriving lower `seq` would shift every later index and churn every id. Deriving the id
 * from the event's own `seq` makes it immune to insertion position. `seq` alone is not enough: it
 * is not unique across sessions (hence `sessionId`), nor across several messages from one event,
 * nor across a reconnect where `seq` restarts (hence `partIndex`, which also breaks collisions -
 * the later message in array order yields, so already-assigned ids never move).
 *
 * One caveat that no converter can remove: `joinExternalMessages` collapses a contiguous run of
 * assistant/tool outputs into a single message and keeps only the *first* output's id. So an event
 * inserted at the head of a run becomes that run's id, and the run's previous id disappears with
 * the message it identified. Every id this function emits is stable; which of them survives
 * chunking is the library's, and `convert.test.ts` pins the behaviour so it is not a surprise.
 */
function makeId(sessionId: string, seq: number, used: Set<string>): string {
  let partIndex = 0;
  let id = `${sessionId}:${seq}:${partIndex}`;
  while (used.has(id)) id = `${sessionId}:${seq}:${++partIndex}`;
  used.add(id);
  return id;
}

/** `argsText` rather than `args`: the library parses it back into `args`, and it survives a
 * non-object `input` (a bare string, an array) that `args` cannot type. */
function jsonText(value: unknown): string {
  if (value === undefined) return "";
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function str(value: unknown, fallback = ""): string {
  return value === undefined || value === null ? fallback : String(value);
}

/**
 * `plan.entries` coerced to a shape the renderer can draw without guarding every field.
 *
 * Coerced rather than passed through, for the same reason every other case here runs its fields
 * through {@link str}: `event.data` is `z.unknown()` on the wire, so a malformed entry is
 * reachable, and a renderer that has to defend itself against one is a renderer that will forget
 * to. A missing `status` becomes `pending` and a missing `priority` becomes `medium` - both are
 * required in the protocol, so an absent one is a bug upstream, and these are the two values that
 * make the row read as "not started, unremarkable" rather than inventing urgency or completion.
 *
 * Takes an array, deliberately: a non-array `entries` is not a plan and the caller has to notice
 * that rather than have it coerced away here. See the `plan` case.
 */
function planEntries(value: readonly unknown[]): KaxPlanEntry[] {
  return value.map((raw) => {
    const entry = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
    return {
      content: str(entry.content),
      status: str(entry.status, "pending"),
      priority: str(entry.priority, "medium"),
    };
  });
}

/** One event's contribution to a thinking run: its text, and whether it continues the step before. */
export interface ThinkingPiece {
  text: string;
  /** True for a streamed fragment, which belongs to the step already open rather than starting one. */
  continues: boolean;
}

/**
 * The reasoning this event contributes to a thinking run, or `undefined` if it contributes none.
 *
 * **Both paths arrive here**, which is the point. `claude_tail`/`codex_tail` have emitted
 * `status { phase: "thinking", detail }` for a whole thinking block since the mirror shipped, and
 * the SDK emits `agent_thought_chunk`; folding only the first would have drawn one kind of content
 * two ways depending on how KAX happened to be watching the agent. They differ in *granularity*
 * only, and `continues` is that difference: a tail status is a finished thought and becomes a step
 * of its own, while a chunk is a fragment of one and is appended to the step already open. A
 * streaming turn emits dozens of chunks, and a step each would shred one paragraph into a column
 * of them. Zero-length chunks are appended like any other, deliberately: an emitter that opens a
 * stream with an empty chunk should still get a row.
 *
 * Two statuses that say `thinking` are deliberately *not* folded in:
 *
 * - one carrying `structured` *at all*, because that is the degradation notice (defect #93) and it
 *   has to keep reaching `StructureNotice` rather than disappearing into a collapsed block. The
 *   test is presence, not `typeof === "boolean"`: the status branch below narrows a non-boolean
 *   `structured` away, so a version-skewed one renders as a plain `[status] thinking` row - which
 *   is a visible loss of the notice, where folding it into a collapsed block is a silent one;
 * - one with no usable detail, because `[status] thinking` with nothing behind it is a marker, and
 *   a block promising reasoning it does not have is worse than the bare line.
 *
 * Exported for `activity.ts`, which quotes the newest thought above the composer and needs the same
 * two answers this gives: what counts as reasoning, and where one run ends. A second copy of the
 * rule is how the strip and the scrollback come to disagree about both.
 */
export function thinkingPiece(
  kind: SessionEventMsg["event"]["kind"],
  d: Record<string, unknown>,
): ThinkingPiece | undefined {
  if (kind === "agent_thought_chunk") return { text: str(d.text), continues: true };
  if (kind !== "status" || d.phase !== THINKING_PHASE || d.structured !== undefined) return undefined;
  return typeof d.detail === "string" && d.detail.trim().length > 0
    ? { text: d.detail, continues: false }
    : undefined;
}

/**
 * Whether an event is the *wordless* thinking signal - see {@link THINKING_HEARTBEAT_PHASE}.
 *
 * Deliberately **not** folded into {@link thinkingPiece}. That function's return value is a piece of
 * text that opens or extends a reasoning run, and a heartbeat has no text: handing back an empty
 * piece would make a `continues: false` reading *reset* an accumulated run, so a heartbeat arriving
 * after the words would erase them. Measured order puts the heartbeats first, but a rule that is
 * only correct in the observed order is a rule that breaks on the first vendor that reorders it.
 */
export function isThinkingHeartbeat(
  kind: SessionEventMsg["event"]["kind"],
  d: Record<string, unknown>,
): boolean {
  return (
    kind === "status" &&
    d.phase === THINKING_HEARTBEAT_PHASE &&
    d.structured === undefined &&
    // `detail` too, though today's emitter attaches none: the phase alone is not a licence to hide
    // words. An emitter that starts putting something readable on this frame gets it drawn like any
    // other status, which is the failure worth having - a visible row nobody wanted beats a
    // suppressed one nobody can retrieve.
    d.detail === undefined
  );
}

/** Local-calendar day key, so "the day changed" is answered in the reader's own timezone. */
function dayKey(at: number): string {
  const local = new Date(at);
  return `${local.getFullYear()}-${local.getMonth()}-${local.getDate()}`;
}

function assistantMessage(id: string, content: ThreadMessageLike["content"]): ThreadMessageLike {
  return { role: "assistant", id, content };
}

function dataMessage(id: string, type: `data-${string}`, data: unknown): ThreadMessageLike {
  return assistantMessage(id, [{ type, data }]);
}

/**
 * A payload as the text behind a disclosure, or `undefined` when there is nothing to show.
 *
 * Two-space JSON for a non-string, so a `{ tier, from, to }` or a `turn/completed` params object is
 * readable rather than one long line. Guarded, because `event.data` is `z.unknown()` on the wire and
 * a cyclic value would otherwise throw out of the converter and take the whole transcript with it —
 * a payload that cannot be serialized is one row's disclosure, not a blank chat view.
 */
function bodyText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") return value.trim().length === 0 ? undefined : value;
  try {
    return JSON.stringify(value, null, 2) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Everything a status carries beyond its phase, as one disclosure body.
 *
 * # Lossless by subtraction, not by a list of fields
 *
 * The first version of this read five named keys — `detail`, `reason`, `message`, `exitCode`,
 * `stderr` — which closed the four defects it was written for and *left the same defect open* for
 * every other field on the wire. `kax-acp`'s `mode` snapshot carries `currentModeId` and
 * `availableModes`; `vendor_version` carries `vendor`, `version`, `raw` and `recordedAgainst`; and
 * a status from a daemon newer than this build carries whatever it likes. All of them were still
 * being dropped, by exactly the mechanism this change exists to undo, and a reviewer reading the
 * old comment would have been told the family was closed.
 *
 * So the rule is subtraction: render the prose fields as prose, and put **everything that is left**
 * in a JSON tail. A status cannot lose a field by not being on a list, and a new emitter needs no
 * change here at all — which is the same argument `levels.ts` makes for classifying by content
 * rather than by a growing set of names.
 *
 * `phase` and `structured` are the two subtractions: the first is on the line, and the second is a
 * routing flag whose meaning is already the sentence `structureRow` picked.
 */
function statusBody(d: Record<string, unknown>, withProse: boolean): string | undefined {
  const parts: string[] = [];
  const detail = bodyText(d.detail);
  if (detail !== undefined) parts.push(detail);
  // The prose, but only when it is not already on the line. See {@link KaxLogData.note}.
  if (withProse) {
    const prose = statusProse(d);
    if (prose !== undefined) parts.push(prose);
  }
  // Kept out of the JSON tail and labelled, because `kax-cli`'s wrapper reads this exact field to
  // end its terminal - it is the one number on a status with a caller contract behind it, and
  // `{"exitCode":1}` reads worse than the words for something that common.
  if (d.exitCode !== undefined && d.exitCode !== null) parts.push(`exit code ${str(d.exitCode)}`);
  const stderr = typeof d.stderr === "string" ? d.stderr.trim() : "";
  if (stderr.length > 0) parts.push(stderr);
  const rest = bodyText(remainingFields(d));
  if (rest !== undefined) parts.push(rest);
  return parts.length === 0 ? undefined : parts.join("\n\n");
}

/** The keys {@link statusBody} has already rendered, in prose, by the time it reaches the tail. */
const RENDERED_STATUS_KEYS: ReadonlySet<string> = new Set([
  "phase",
  "structured",
  "detail",
  "reason",
  "message",
  "exitCode",
  "stderr",
]);

/**
 * Whatever a status carries that nothing above has drawn, or `undefined` when it carries nothing.
 *
 * `undefined` for an empty result rather than `{}`, because `bodyText` renders `{}` as two visible
 * characters and a disclosure that opens onto an empty object is worse than no disclosure.
 */
function remainingFields(d: Record<string, unknown>): Record<string, unknown> | undefined {
  const rest: Record<string, unknown> = {};
  let found = false;
  for (const [key, value] of Object.entries(d)) {
    if (RENDERED_STATUS_KEYS.has(key) || value === undefined) continue;
    rest[key] = value;
    found = true;
  }
  return found ? rest : undefined;
}

/**
 * The sentence a status carries for a reader: `reason`, or `message` when there is no reason.
 *
 * Both keys rather than one because two subsystems chose different names for the same thing —
 * `pty/adapter.rs` and `version.rs` write `reason`, `kax-acp` writes `message` — and neither was
 * ever read by a renderer. Joined rather than picked when both are present, which no emitter does
 * today: dropping one silently is how the next emitter's words go missing.
 */
function statusProse(d: Record<string, unknown>): string | undefined {
  const found = (["reason", "message"] as const)
    .map((key) => (typeof d[key] === "string" ? (d[key] as string).trim() : ""))
    .filter((text) => text.length > 0);
  return found.length === 0 ? undefined : found.join(" ");
}

/**
 * The `values` and `keyValues` for a line whose `{{who}}` names a decider: the name as it is, or,
 * for a record the daemon marked `origin: "local"` (#893), the name inside the localised
 * "(local, unverified)" phrase.
 */
function attributedWho(
  who: string,
  d: Record<string, unknown>,
  values: Record<string, string>,
): [Record<string, string>, Record<string, KeyValue>?] {
  if (d.origin !== "local") return [{ who, ...values }];
  return [values, { who: { key: "common.attribution.localUnverified", values: { name: who } } }];
}

/** One `lines` entry. A helper only so the literal keys below stay checkable at the call site. */
function line(
  key: MessageKey,
  values?: Record<string, string>,
  keyValues?: Record<string, KeyValue>,
): LogLine {
  return {
    key,
    ...(values === undefined ? {} : { values }),
    ...(keyValues === undefined ? {} : { keyValues }),
  };
}

/**
 * Build one machinery row.
 *
 * `phase` is carried **only** when there is no label for it, which is what makes the renderer's
 * branch total: `lines` non-empty means prose, `lines` empty means draw the vendor's own word in
 * monospace. Carrying both would leave the renderer choosing, and two places choosing is how the
 * strip and the scrollback came to disagree about thinking.
 */
function logRow(
  level: LogLevel,
  kind: string,
  lines: readonly LogLine[],
  options: { phase?: string; note?: string; body?: string } = {},
): KaxLogData {
  return {
    level,
    kind,
    lines,
    ...(lines.length === 0 && options.phase !== undefined ? { phase: options.phase } : {}),
    ...(options.note === undefined ? {} : { note: options.note }),
    ...(options.body === undefined ? {} : { body: options.body }),
  };
}

/**
 * Whether a row's own prose belongs **on** the line rather than behind it.
 *
 * The two loud tiers only. A warning is by definition the case where interrupting the reader is the
 * point — "nothing more can be read from this terminal, and a message sent to this session from
 * here is refused" is not a thing to make somebody click for. At `debug` and below the same string
 * is still carried, in `body`, because a paragraph per row down there is the wall this removes.
 */
function proseOnTheLine(level: LogLevel): boolean {
  return level === "error" || level === "warn";
}

/**
 * A status as a row: the phase's label when it has one, else the phase itself.
 *
 * The `body` is dropped when it would only repeat the line, and `interrupted` is the case that
 * proves the rule is needed: its whole payload is `[Request interrupted by user]`, which is the
 * label again in the vendor's punctuation. A disclosure promising more and holding a paraphrase is
 * worse than no disclosure — it costs the reader a click to learn nothing.
 */
function statusRow(level: LogLevel, d: Record<string, unknown>): KaxLogData {
  if (typeof d.structured === "boolean") return structureRow(level, d);
  const phase = str(d.phase, "status");
  const key = phaseLabelKey(phase);
  const loud = proseOnTheLine(level);
  const body = statusBody(d, !loud);
  const note = loud ? statusProse(d) : undefined;
  return logRow(level, "status", key === undefined ? [] : [line(key)], {
    phase,
    ...(note === undefined ? {} : { note }),
    ...(body === undefined || (key !== undefined && redundantWithLabel(phase, body)) ? {} : { body }),
  });
}

/**
 * The degradation notice (#93) and its retraction, as one row — and **the reason stays on the
 * line**.
 *
 * This is the second and last exception to "the payload goes behind the disclosure", and it is the
 * same exception the `error` case makes: here the payload *is* the message. `pty` mode has two
 * channels — the terminal's bytes and the vendor's transcript, which is the only source of
 * structured events — and when the second is missing the chat stays empty for the life of the
 * session while the terminal beside it looks perfectly healthy. The daemon has always said so
 * (`status { structured: false, reason }`, emitted for exactly this); the converter used to keep
 * `phase` and drop the rest, so the reader got `[status] running` and no explanation. Making them
 * click for the reason now would re-open that defect in a milder form.
 *
 * Four keys rather than two with an optional slot, because a sentence with an empty interpolation in
 * the middle of it reads as a typo, and i18next leaves the braces in place when nothing is supplied.
 */
function structureRow(level: LogLevel, d: Record<string, unknown>): KaxLogData {
  const structured = d.structured === true;
  const raw = typeof d.reason === "string" ? d.reason.trim() : "";
  // The daemon's own sentence, which is not written to be concatenated: it ends without punctuation,
  // and running the hint straight onto it produced "…terminal bytes only The terminal view still…".
  // Terminated here rather than there, because the wording belongs to whoever emitted it.
  const reason = raw === "" ? "" : /[.!?]$/.test(raw) ? raw : `${raw}.`;
  const key: MessageKey = structured
    ? reason === ""
      ? "session.transcript.log.structureBackBare"
      : "session.transcript.log.structureBack"
    : reason === ""
      ? "session.transcript.log.structureLostBare"
      : "session.transcript.log.structureLost";
  // **The body still comes along**, and leaving it off was a real loss rather than a tidy omission:
  // this branch is taken on the *flag*, whatever else the frame carries, so a version-skewed emitter
  // that hangs a `detail` (or an `exitCode`, or a field nobody has named) on a degradation notice
  // had it dropped on the floor — by the same mechanism the whole change is undoing, one branch
  // over. `withProse: false` because the reason is already in the sentence above.
  // (Raised by an independent review.)
  const body = statusBody(d, false);
  return logRow(level, "status", [reason === "" ? line(key) : line(key, { reason })], {
    ...(body === undefined ? {} : { body }),
  });
}

/**
 * Payloads that are a restatement of their own phase's label, **matched exactly**.
 *
 * Two phases in the corpus carry a payload that says only what the label says: `interrupted`, whose
 * whole detail is the CLI's marker, and `compact_boundary`, whose detail is the words "Conversation
 * compacted". For those the disclosure would cost a click and yield a paraphrase, which teaches a
 * reader to stop clicking.
 *
 * **A pattern per phase rather than a length cap**, and the first version got this wrong: it dropped
 * *any* payload under 120 characters for these two phases, on the argument that a longer one must
 * be new information. That is not sound — `"cancelled before saving draft a.ts"` is 34 characters
 * and is new information, and it would have been dropped, silently, by the same class of bug this
 * change exists to fix. Anchored and exact, so a marker with anything appended to it survives.
 * (Raised by an independent review.)
 */
const LABEL_SAYS_IT_ALL: Readonly<Record<string, RegExp>> = {
  // The `regex` half of `mirror::human_input::interrupted`, anchored whole: the tail is what the
  // CLI varies (`for tool use`), and anything beyond the bracket is a sentence somebody added.
  interrupted: /^\s*\[Request interrupted by user[^\]\n]*\]\s*$/,
  compact_boundary: /^\s*Conversation compacted\.?\s*$/i,
};

function redundantWithLabel(phase: string, body: string): boolean {
  return LABEL_SAYS_IT_ALL[phase]?.test(body) ?? false;
}

/**
 * An event kind this build has no case for, or a payload that failed its own shape check.
 *
 * `trace`, because the row's only content is the wire kind and the raw bytes behind it. It is
 * reachable two ways and both are worth keeping visible at *some* level: a daemon speaking a kind
 * newer than this build (which is what the `never` fence at the bottom of the switch exists for),
 * and a `plan` whose `entries` is not a list — the one payload the converter refuses to coerce,
 * because `[]` would render as "the agent abandoned its plan".
 */
function unknownRow(kind: string, data: unknown): KaxLogData {
  return logRow("trace", kind, [line("session.transcript.log.unknownKind", { kind })], {
    body: bodyText(data),
  });
}

/**
 * Converts a session transcript into assistant-ui messages.
 *
 * `sessionId` is supplied by the caller rather than read off the events so that a transcript
 * rendered under a synthetic scope (an archive view, a mirror) keeps one id namespace.
 *
 * Callers that convert the *same growing array* repeatedly - which is every live transcript -
 * should go through {@link createMessageMemo} instead. This function allocates a fresh object per
 * message on every call, and assistant-ui caches on those objects' **identity**.
 */
/**
 * For each `user_message`'s **index**, the last in-band instant of the round it opened.
 *
 * One forward pass, and it reads as a fold: every event stamps the round that is currently open, so
 * the value left behind when the next prompt arrives is the last one. That is why this cannot be
 * done from `out` — the map is keyed on the *event* array, which is the only sequence that still has
 * the events a renderer never sees.
 *
 * `OUT_OF_BAND_SEQ` events are skipped, and the exclusion is load-bearing rather than tidy for the
 * reason `joinHistory` records: a per-connection refusal carries the clock at the moment it was
 * refused and has no position in the conversation at all. One of those arriving a day later would
 * close the open round at *now*, and a round that took twenty seconds would report twenty-nine
 * hours.
 */
function roundEndStamps(events: readonly SessionEventMsg[]): Map<number, RoundClose> {
  const ends = new Map<number, RoundClose>();
  /** The prompt whose round is open, and the newest in-band stamp seen since it. */
  let open: number | undefined;
  let last: string | undefined;
  let durationMs: number | undefined;
  /**
   * The newest lifecycle verdict seen since the open prompt, and `undefined` again the moment the
   * agent goes back to work.
   *
   * Cleared on a non-idle edge rather than only overwritten, which is what keeps a round that
   * *resumed* from reporting the reason it stopped the first time: `_error` is documented as not
   * necessarily terminal (a codex turn failure can be followed by a retry), so a round that errored
   * and then ran on to `end_turn` must end `done`, and one that errored and never came back must end
   * `failed`. Both fall out of "the last edge wins, and `running` is not a verdict".
   */
  let verdict: KaxRoundOutcome | undefined;
  /*
    **One `Map` write per round, not per event**, and a plain loop rather than `forEach`.

    The first version stamped the open round on every single event, overwriting the same key
    thousands of times to leave the last one behind — correct, and four times the writes on a
    transcript of `[prompt, call, result, text]` turns. `convert.perf.test.ts` measured it: the cost
    of 8k events against 2k rose from ~3.6x to ~5.0x, which on the shared CI runner (where the whole
    convert is ~26ms and the ratio ceiling is 12) was the difference between passing and not.

    Carrying the stamp in a local and flushing it when the round closes is the same answer with the
    writes removed.
  */
  for (let index = 0; index < events.length; index += 1) {
    const event = events[index]!;
    // No position in the conversation, so it can neither open a round nor close one. See below.
    if (event.seq === OUT_OF_BAND_SEQ) continue;
    // A steer (#1443) was read inside the running round: it extends that round, it does not open one.
    if (event.event.kind === "user_message" && dataOf(event).steer !== true) {
      if (open !== undefined && last !== undefined) ends.set(open, { endedAt: last, outcome: verdict, durationMs });
      open = index;
      last = event.ts;
      verdict = undefined;
      durationMs = undefined;
      continue;
    }
    if (open !== undefined) last = event.ts;
    if (open !== undefined && event.event.kind === "status") {
      const data = dataOf(event);
      if (data.phase === "task_started" || data.phase === "turn/started") {
        durationMs = undefined;
        verdict = undefined;
      } else if (data.phase === "task_complete" || data.phase === "turn_aborted" || data.phase === "turn/completed") {
        const turn = (data.detail as { turn?: { durationMs?: unknown; status?: unknown } } | undefined)?.turn;
        const ms = data.phase === "turn/completed" ? turn?.durationMs : data.durationMs;
        if (typeof ms === "number" && Number.isSafeInteger(ms) && ms >= 0) durationMs = ms;
        verdict = data.phase === "turn_aborted" || turn?.status === "interrupted" ? "cancelled"
          : turn?.status === "failed" ? "failed" : verdict ?? "done";
      }
    }
    // The round's own verdict, straight off the lifecycle stream. See `verdict` above for why a
    // non-idle edge clears it rather than being ignored.
    if (open !== undefined && event.event.kind === "state_update") {
      const data = dataOf(event);
      if (data.state === "idle") {
        verdict = roundOutcomeOf(str(data.stopReason) || undefined) ?? verdict;
      } else {
        verdict = undefined;
        durationMs = undefined;
      }
    }
  }
  // The round still open at the end of the transcript, which for a live session is the one running.
  if (open !== undefined && last !== undefined) ends.set(open, { endedAt: last, outcome: verdict, durationMs });
  return ends;
}

/**
 * The level of a request nobody was asked about, and of its answer (#1417).
 *
 * In no-approval mode KAX's gate allows each request itself, and drawing the pair at `info` put
 * two rows in the chat for every tool call — 670 rows over one session's 335 calls, burying the
 * tool rows they were about. `debug` keeps them a level away rather than gone: the record still
 * names whoever switched approvals off, and a reader who raises the level sees every one.
 */
const AUTOMATIC_LEVEL: LogLevel = "debug";

/**
 * The request ids the gate answered by itself, read off `approval_resolved`'s `automatic` flag.
 *
 * A pass of its own because the request comes *before* its answer, so the request's row cannot
 * know it was automatic from what precedes it. Only `automatic: true` counts: a click, a stored
 * rule, or an answer from a daemon that predates the flag all stay at `info`.
 */
function automaticallyApproved(events: readonly SessionEventMsg[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const event of events) {
    if (event.event.kind !== "approval_resolved") continue;
    const d = dataOf(event);
    if (d.automatic === true && typeof d.requestId === "string") ids.add(d.requestId);
  }
  return ids;
}

/** What {@link roundEndStamps} knows about a round, keyed on the prompt's event index. */
type RoundClose = { endedAt: string; outcome: KaxRoundOutcome | undefined; durationMs: number | undefined };

const EMPTY_NUMBER_SET: ReadonlySet<number> = new Set();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();
const EMPTY_STRING_MAP: ReadonlyMap<number, string> = new Map();
const EMPTY_NUMBER_MAP: ReadonlyMap<number, number> = new Map();
const EMPTY_WAITS = { hidden: EMPTY_NUMBER_SET, outputs: EMPTY_STRING_MAP, settledAt: EMPTY_NUMBER_MAP };
const EMPTY_NATIVE_COMMANDS = {
  byCall: new Map<number, CodexCommand[]>(),
  independent: new Map<number, CodexCommand>(),
  hidden: EMPTY_NUMBER_SET,
  coveredByCall: new Map<number, number[]>(),
};
const EMPTY_PROCESSES = {
  hidden: EMPTY_NUMBER_SET,
  results: new Map<number, { result: unknown; isError: boolean }>(),
};
const EMPTY_AGY_TASKS: ReadonlyMap<number, AntigravityTaskResult> = new Map();

export function eventsToMessages(
  allEvents: readonly SessionEventMsg[],
  sessionId: string,
  minLevel: LogLevel = DEFAULT_LOG_LEVEL,
): ConverterMessage[] {
  // Single pre-scan: filter subagent events (reusing `allEvents` directly when none are present)
  // and detect whether any Codex/Antigravity/approval/plan pre-passes have matching inputs.
  let filtered: SessionEventMsg[] | undefined;
  let hasExecTool = false;
  let hasCodexCommandStatus = false;
  let hasCodexProcessTool = false;
  let hasRunCommand = false;
  let hasSystemMessage = false;
  let hasApprovalResolved = false;
  let hasPlan = false;
  let hasHiddenTool = false;
  for (let i = 0; i < allEvents.length; i += 1) {
    const event = allEvents[i]!;
    if (isSubagentEvent(event)) {
      if (filtered === undefined) filtered = allEvents.slice(0, i);
      continue;
    }
    if (filtered !== undefined) filtered.push(event);
    const kind = event.event.kind;
    if (kind === "tool_call") {
      const name = dataOf(event).name;
      if (typeof name === "string") {
        if (name === "exec" || name === "functions.exec") {
          hasExecTool = true;
          hasCodexProcessTool = true;
        } else if (
          name === "exec_command"
          || name === "functions.exec_command"
          || name === "write_stdin"
          || name === "functions.write_stdin"
        ) {
          hasCodexProcessTool = true;
        } else if (name === "run_command") {
          hasRunCommand = true;
        }
        if (HIDDEN_TOOLS.has(name)) hasHiddenTool = true;
      }
    } else if (kind === "status") {
      const phase = dataOf(event).phase;
      if (phase === "codex_command_completed") hasCodexCommandStatus = true;
      else if (phase === "system_message") hasSystemMessage = true;
    } else if (kind === "approval_resolved") {
      hasApprovalResolved = true;
    } else if (kind === "plan") {
      hasPlan = true;
    }
  }
  const events: readonly SessionEventMsg[] = filtered ?? allEvents;
  const waits = hasExecTool ? foldCodexCellWaits(events) : EMPTY_WAITS;
  const nativeCommands = hasExecTool || hasCodexCommandStatus ? linkCodexCommands(events, waits) : EMPTY_NATIVE_COMMANDS;
  const processes = hasCodexProcessTool ? planCodexProcessRows(events, waits.outputs) : EMPTY_PROCESSES;
  const agyTasks = hasRunCommand && hasSystemMessage ? planAntigravityTaskResults(events) : EMPTY_AGY_TASKS;
  const automatic = hasApprovalResolved ? automaticallyApproved(events) : EMPTY_STRING_SET;
  const out: ConverterMessage[] = [];
  const usedIds = new Set<string>();
  const usedToolCallIds = new Set<string>();

  // Pass 1 - index every tool call before emitting anything, so a result that arrives *before*
  // its call (out-of-order seq) still pairs instead of being reported as an orphan.
  const recordByIndex = new Map<number, CallRecord>();
  const callsByWireId = new Map<string, CallRecord[]>();
  const promoted = hasPlan && hasHiddenTool ? promotedTodoWrites(events) : EMPTY_NUMBER_SET;
  const execCells = hasExecTool ? drawnExecCells(events, waits.outputs) : EMPTY_NUMBER_SET;
  const unwrappedCommands = nativeCommands.byCall.size > 0 && execCells.size > 0
    ? new Map([...nativeCommands.byCall]
      .filter(([index]) => execCells.has(index))
      .flatMap(([, commands]) => commands.map((command) => [command.id, command] as const)))
    : new Map<string, CodexCommand>();
  events.forEach((event, index) => {
    if (event.event.kind !== "tool_call") return;
    const data = dataOf(event);
    const wireId = rawToolCallId(data);
    const record: CallRecord = {
      toolCallId: uniqueToolCallId(wireId ?? `kax-tool:${sessionId}:${event.seq}`, event.seq, usedToolCallIds),
      runId: -1,
      consumed: false,
      hidden: (typeof data.name === "string" && HIDDEN_TOOLS.has(data.name) && promoted.has(index)) || execCells.has(index) || nativeCommands.hidden.has(index) || waits.hidden.has(index) || processes.hidden.has(index),
    };
    recordByIndex.set(index, record);
    // A call with no id at all is unpairable - registering it under "" would let it swallow an
    // unrelated id-less result. It still renders; it just never receives one.
    if (wireId === undefined) return;
    const list = callsByWireId.get(wireId);
    if (list) list.push(record);
    else callsByWireId.set(wireId, [record]);
  });

  const roundEnds = roundEndStamps(events);

  // A user message ends the assistant run the library folds tool results into
  // (`chunkExternalMessages` flushes on a user/system role), so a `{role:"tool"}` message emitted
  // across that boundary would find no call and be dropped. `runId` tracks which run a call is in.
  let runId = 0;

  /**
   * The three things that supersede themselves rather than accumulate, held open while they can
   * still absorb the next event of their kind. Each is an object already pushed onto `out`, mutated
   * in place - the same relocation the `tool_result` case does onto its `tool_call` part, and safe
   * for the same reason: every message here is built fresh inside this call, so nothing a previous
   * call (or `createMessageMemo`) is still holding can be reached from here.
   *
   * A plan and a usage report replace rather than accumulate - each is complete on its own - so
   * both of these overwrite. Reasoning is handled by the live activity line.
   */
  let openPlan: KaxPlanData | undefined;
  let openUsage: OpenLogRow | undefined;

  /**
   * Picks the call a result belongs to, oldest-first within each tier so that
   * call/result/call/result keeps its pairing when a wire id repeats:
   *
   *  1. an unpaired call already emitted in the current run - the ordinary case;
   *  2. an unpaired call from an earlier run - the id was reused across turns;
   *  3. an unpaired call still ahead in the array - the result outran its own call.
   *
   * Tier 1 before tier 2 matters: an abandoned call that never got a result would otherwise
   * swallow the result belonging to a fresh call made with the same id after a user turn.
   */
  const takeCall = (wireId: string | undefined): CallRecord | undefined => {
    if (wireId === undefined) return undefined;
    const list = callsByWireId.get(wireId);
    if (list === undefined) return undefined;
    let sameRun: CallRecord | undefined;
    let earlierPart: CallRecord | undefined;
    let ahead: CallRecord | undefined;
    for (let i = 0; i < list.length; i += 1) {
      const c = list[i]!;
      if (c.consumed) continue;
      if (c.part) {
        if (c.runId === runId) {
          sameRun = c;
          break;
        }
        if (earlierPart === undefined) earlierPart = c;
      } else if (ahead === undefined) {
        ahead = c;
      }
    }
    const record = sameRun ?? earlierPart ?? ahead;
    if (record) record.consumed = true;
    return record;
  };

  /**
   * When the last **human turn** opened — the left-hand side of every gap measurement.
   *
   * Moved only by a `user_message`, so neither the agent's prose nor a burst of tool calls between
   * two prompts resets it: the gap a divider measures is how long the *reader* was away, and only a
   * prompt says they came back.
   */
  let lastPromptAt: number | undefined;

  events.forEach((event, index) => {
    const { kind } = event.event;
    const d = dataOf(event);
    const id = (): string => makeId(sessionId, event.seq, usedIds);

    /**
     * Emit a separator above this event's message, if the silence before it earns one.
     *
     * **Called from the `user_message` case and nowhere else.** The agent's own words are not one of
     * the places a divider belongs: a time on its side would read as the agent's, and the round
     * header directly above already says when the turn ended ("done 14:32"), so a second clock would
     * be the same fact twice. What a reader wants from a transcript is when *they* said something.
     *
     * Everything else a transcript carries is machinery around somebody's words — a status row, a
     * plan checklist, a usage reading, reasoning, and above all a tool call and its result. Let
     * machinery anchor a divider and a slow `cargo build` gets one wedged between the call and the
     * output of that same call, which is not two runs of conversation but one thing cut in half.
     *
     * Called immediately before the case pushes its own message, which is what makes two dividers in
     * a row — and a divider with nothing under it — unreachable rather than unlikely.
     *
     * `words` has to trim non-empty, and that is not fastidiousness: `fromThreadMessageLike` drops a
     * text part whose text does not trim, so a whitespace-only `user_message` is a message that is
     * never drawn. Anchoring on one would leave a divider timestamped from something the reader
     * cannot see, which is the single way this design could put a separator above nothing.
     *
     * The id is built here rather than taken from `makeId`, and the difference matters. `makeId`
     * hands out `${sessionId}:${seq}:${partIndex}` from a shared set, so an extra draw would
     * renumber every later message that shares a `seq`. `kax-time:` is a namespace of its own, one per event, so the messages are
     * numbered exactly as they would be if separators did not exist.
     */
    const separate = (words: string): void => {
      if (words.trim().length === 0) return;
      const at = Date.parse(event.ts);
      // An unparseable `ts` is not a boundary. Silently measuring from `NaN` would either draw a
      // divider on every event or on none, and both are worse than leaving the run unsplit.
      if (Number.isNaN(at)) return;
      const previous = lastPromptAt;
      lastPromptAt = at;
      /*
        **Nothing above the first prompt**, which is #447's decision and still holds: a separator
        separates, and above the first turn there is nothing on the other side to separate from. A
        date pinned to the top of every transcript spends a row saying nothing in the commonest case
        of all, a session being read while it is still running.
      */
      if (previous === undefined) return;
      const dayChanged = dayKey(previous) !== dayKey(at);
      // A day change is its own trigger, independent of the gap: two prompts ten minutes either side
      // of midnight are not a continuous run, however close together the clock says they are.
      if (!dayChanged && at - previous <= TIME_DIVIDER_GAP_MS) return;
      // A transcript delivered out of order can put a lower `ts` after a higher one; `at - previous`
      // is then negative and no gap divider is drawn, which is the right answer. A *day* divider
      // still is, because the day genuinely differs and saying so beats silence.
      const dividerId = `kax-time:${sessionId}:${event.seq}`;
      // Two `seq` spaces can meet in one array (history pages, a cached copy, the live ring), and a
      // second divider under an id already used would be a duplicate message key. Skipping it costs
      // one separator; the id has to stay as it is, because `parseMessageId` reads the seq back out.
      if (usedIds.has(dividerId)) return;
      usedIds.add(dividerId);
      out.push(
        dataMessage(dividerId, DATA_PART.timeDivider, {
          at: event.ts,
          dayChanged,
        } satisfies KaxTimeDividerData),
      );
    };

    /**
     * Push one machinery row, unless the reader asked for less than its level.
     *
     * **The id is consumed either way, and that is the load-bearing line in this function.**
     * `makeId` hands out `${sessionId}:${seq}:${partIndex}` from a shared set, so a filtered row
     * that skipped its id would renumber every later message sharing that `seq` — and since the
     * filter is the *setting*, moving the level from `info` to `debug` would re-key rows the change
     * has nothing to do with and remount them under the reader. Reserving the slot keeps every
     * message on exactly the id it would have had at any other level.
     *
     * Filtering here rather than in the renderer is deliberate: assistant-ui caches on message
     * identity and `convert.perf.test.ts` guards the conversion ratio at 8k events, so emitting
     * eight thousand rows for a renderer to discard would pay the whole cost of the noise to show
     * none of it.
     */
    const emitLog = (row: KaxLogData): void => {
      const reserved = id();
      if (!showsAt(row.level, minLevel)) return;
      out.push(dataMessage(reserved, DATA_PART.log, row));
    };

    // Live phases are not transcript messages. Keep structured-mode notices, which also use status.
    if (kind === "status" && d.structured === undefined &&
      (d.phase === THINKING_PHASE || d.phase === THINKING_HEARTBEAT_PHASE || d.phase === "responding")) return;

    switch (kind) {
      case "assistant_text": {
        out.push(assistantMessage(id(), [{ type: "text", text: str(d.text), providerMetadata: { kax: { sourceSeq: event.seq } } }]));
        break;
      }

      case "tool_call": {
        const record = recordByIndex.get(index);
        // Unreachable: pass 1 records every tool_call. Guarded rather than asserted.
        if (!record) break;
        const acpKind = typeof d.kind === "string" && d.kind.length > 0 ? d.kind : undefined;
        const part: ToolCallPartDraft = {
          type: "tool-call",
          toolCallId: record.toolCallId,
          toolName: str(d.name, "tool"),
          argsText: jsonText(d.input),
          ...(nativeCommands.byCall.has(index) || nativeCommands.coveredByCall.has(index) || acpKind !== undefined ? { providerMetadata: { kax: {
            ...(nativeCommands.byCall.has(index) ? { codexCommands: nativeCommands.byCall.get(index)! } : {}),
            ...(nativeCommands.coveredByCall.has(index) ? { coveredCodexCalls: nativeCommands.coveredByCall.get(index)! } : {}),
            ...(acpKind !== undefined ? { acpKind } : {}),
          } } } : {}),
        };
        if (record.pendingResult) {
          part.result = record.pendingResult.result;
          part.isError = record.pendingResult.isError;
          // The result came first, so its stamp is earlier than this one and no gap is worked out;
          // the wire's own exit code and duration still apply.
          stampOutcome(part, record.pendingResult.data, undefined, record.pendingResult.ts, record.pendingResult.nativeOutput);
        }
        record.part = part;
        record.runId = runId;
        record.callTs = event.ts;
        // Recorded but not drawn: the `plan` event beside this call renders the same todos as a
        // checklist. `record.part` is still set so a result that arrives later has somewhere to go.
        if (!record.hidden) out.push(assistantMessage(id(), [part]));
        break;
      }

      case "tool_result": {
        // `output`, never `content`: every adapter normalizes to `output` — the SDK, app-server,
        // ACP and transcript-mirror normalizers alike — and reading `content` shipped for months
        // rendering every tool result empty (fixed in cbc67fd). Only a *missing* output is substituted, and
        // only because `result === undefined` is how the library spells "still running"; an
        // explicit `null` is a real value and is passed through.
        const projected = processes.results.get(index);
        const agyTask = agyTasks.get(index);
        const result = projected
          ? projected.result
          : agyTask
            ? agyTask.output
            : waits.outputs.get(index) ?? (d.output === undefined ? "" : d.output);
        const isError = projected ? projected.isError : agyTask ? agyTask.isError : d.isError === true;
        const outcomeData = projected
          ? { attachments: d.attachments }
          : agyTask
            ? {
                attachments: d.attachments,
                ...(agyTask.exitCode !== undefined ? { exitCode: agyTask.exitCode } : {}),
                ...(agyTask.durationMs !== undefined ? { durationMs: agyTask.durationMs } : {}),
              }
            : d;
        const outcomeTs = agyTask?.completedTs ?? event.ts;
        const wireId = rawToolCallId(d);
        const record = takeCall(wireId);

        if (!record) {
          // Orphan: no call to fold into, and a bare `{role:"tool"}` message would be silently
          // dropped by the library. Synthesize a call part so the output still renders.
          const part: ToolCallPartDraft = {
            type: "tool-call",
            toolCallId: uniqueToolCallId(wireId ?? `kax-tool:${sessionId}:${event.seq}`, event.seq, usedToolCallIds),
            toolName: UNKNOWN_TOOL_NAME,
            argsText: "",
            result,
            isError,
            providerMetadata: ORPHAN_METADATA,
          };
          stampOutcome(part, outcomeData, undefined, outcomeTs, agyTask !== undefined);
          out.push(assistantMessage(id(), [part]));
          break;
        }

        // Its call was never drawn, so a `{role: "tool"}` message here would reference a part that
        // is not in `out` and be dropped anyway. Consumed, and that is all.
        if (record.hidden) break;

        if (!record.part) {
          // The call is later in the array; attach the result when it is emitted.
          record.pendingResult = { result, isError, data: outcomeData, ts: outcomeTs, nativeOutput: agyTask !== undefined };
          break;
        }

        // The part is emitted by reference, so stamping it after the push still reaches the render.
        // The projected Codex result includes the process's outcome across every continuation.
        stampOutcome(record.part, outcomeData, record.callTs, outcomeTs, agyTask !== undefined);

        if (record.runId === runId) {
          out.push({ role: "tool", toolCallId: record.toolCallId, result, isError });
          break;
        }

        // A user message separated the call from its result, so the fold would drop it. Attach it
        // to the call part instead: same rendered outcome, at the call site rather than here.
        record.part.result = result;
        record.part.isError = isError;
        break;
      }

      case "user_message": {
        /*
          **A steer is part of the turn it steered (#1443)**, logged where the agent read it — between
          the tool calls it fell between. A user bubble would open a new round and split the turn in
          two, so it is a labelled row inside the running one. Pushed past the level filter: these are
          a person's words, not machinery a reader may choose to hide.
        */
        if (d.steer === true) {
          out.push(dataMessage(id(), DATA_PART.log, logRow("info", "user_message", [
            { key: "session.transcript.log.steer", values: { name: str(d.name) } },
          ], { note: str(d.text) })));
          break;
        }
        separate(str(d.text));
        const author: KaxAuthor = { userId: str(d.userId), name: str(d.name) };
        const custom: Record<string, unknown> = { author };
        // The span of the round this prompt opens. Always present, because every prompt opens a
        // round - `endedAt` falls back to the prompt's own instant while nothing has answered it.
        // See {@link KaxRoundSpan} for why it lives here rather than on the agent's messages.
        const close = roundEnds.get(index);
        custom["round"] = {
          startedAt: event.ts,
          promptIndex: index,
          endedAt: close?.endedAt ?? event.ts,
          ...(close?.durationMs === undefined ? {} : { durationMs: close.durationMs }),
          // Spread rather than always written: a round with no lifecycle edge behind it must carry
          // no `outcome` key at all, so an archive from before this landed and a live round still
          // running are the same shape to every reader.
          ...(close?.outcome === undefined ? {} : { outcome: close.outcome }),
        } satisfies KaxRoundSpan;
        // `fullText` is present only when the payload sent to the model differed from what the
        // person typed - a slash command expanded, Antigravity metadata tags, or a whole AGENTS.md
        // prepended. Treated as debug info so normal transcripts show only the human's words and
        // attached thumbnails, while switching log level to `debug` / `trace` reveals the raw
        // model payload.
        if (typeof d.fullText === "string" && d.fullText.length > 0 && showsAt("debug", minLevel)) {
          custom["sent"] = {
            fullText: d.fullText,
            injected: Array.isArray(d.injected) ? (d.injected as KaxSentPayload["injected"]) : [],
          } satisfies KaxSentPayload;
        }
        // Present and non-empty means this turn was addressed to a colleague and withheld from the
        // agent. Carried even when empty-after-filtering is impossible, because the *absence* of the
        // key is what every older event has and must keep meaning "an ordinary turn".
        if (Array.isArray(d.mentions) && d.mentions.length > 0) {
          custom["mentions"] = d.mentions as KaxMentions;
        }
        // What the person pasted or attached, when an archive carried it (live turns have none).
        const attachments = attachmentsOf(d);
        if (attachments !== undefined) custom["attachments"] = attachments;
        /*
          **Who composed this turn, when nobody typed it.**

          `origin` alone says *that* automation produced it; `pluginOrigin` says which plugin asked,
          and it is carried here so a reader sees it in any viewer and after a restart — which is the
          whole reason it is a protocol field rather than a badge the sender's own window draws. The
          id is what a reader keys on and the name is what they recognise; both are rendered, and
          both are text, because a plugin's manifest name is chosen by the plugin.

          Carried as a small named shape rather than the raw event data, so a renderer cannot reach
          a field this file did not decide to expose.
        */
        /*
          **The class first, and independently of the identity.**

          These were one `if`/`else if` and must not be: a `{"origin": "plugin"}` whose `pluginOrigin`
          is missing or malformed — an older peer, a hand-written command, a field the daemon dropped
          — took the plugin branch, failed the id check inside it, and set *neither* key. The turn
          then rendered as an ordinary human message while explicitly declaring itself
          machine-authored, which is the one thing this line must never get wrong. The class is what
          a reader dispatches on; the identity is an enrichment of it.
        */
        Object.assign(custom, turnOrigin(d));
        out.push({
          role: "user",
          id: id(),
          content: [{ type: "text", text: str(d.text) }],
          metadata: { custom },
        });
        runId += 1;
        // A new turn is a new plan and a fresh occupancy reading: see those cases for why both folds
        // are scoped to a turn.
        openPlan = undefined;
        openUsage = undefined;
        break;
      }

      case "status": {
        if (d.phase === "codex_command_completed") {
          const reported = unwrappedCommands.size > 0 ? readCodexCommand(d.detail) : undefined;
          const command = nativeCommands.independent.get(index) ??
            (reported === undefined ? undefined : unwrappedCommands.get(reported.id));
          if (reported !== undefined) unwrappedCommands.delete(reported.id);
          if (command) out.push(assistantMessage(id(), [{
            type: "tool-call", toolCallId: uniqueToolCallId(command.id, event.seq, usedToolCallIds),
            toolName: "commandExecution", argsText: jsonText(commandInput(command)), result: command.output,
            isError: command.isError, providerMetadata: commandMetadata(command),
          }]));
          break;
        }
        // The end-of-turn `result` status is claude's final text again: `normalize.rs` copies it
        // into `detail`, and the `assistant_text` events just above already carried it - so the row
        // was a collapsed duplicate of the answer it followed, on every single reply. Dropped here
        // and here only: the event stays on the wire, in the daemon and in archives, so this is a
        // rendering decision that loses nothing and can be reversed in one line.
        //
        // `structured` present is the exception, and the same one `thinkingPiece` makes: that is
        // defect #93's degradation notice, and a version-skewed emitter that hangs one on this
        // phase must still reach `StructureNotice` rather than vanish.
        if (d.phase === RESULT_PHASE && d.structured === undefined) break;
        // Everything else is a row with a level. The old rule here - "draw nothing when the frame
        // says only its own name" - is now the *fallback tier* in `levels.ts` rather than a
        // suppression, which is what let `KEPT_BARE_PHASES` go: `exited` and `compact_summary` are
        // drawn because of their level, not because they were on a list of exceptions to a cliff.
        emitLog(statusRow(levelOf(kind, d), d));
        break;
      }

      case "transcript_line": {
        // `text` is the rendered line; `parsed` rides along when the tail adapter managed to parse
        // the line but produced no first-class event, so nothing on the wire is discarded here.
        // Both go in the body: this is the debug escape hatch (`raw_unknown_lines`), so the row is
        // a raw payload end to end and has no line of its own to draw.
        const text = str(d.text ?? d.raw);
        const parsed = d.parsed === undefined ? undefined : bodyText(d.parsed);
        emitLog(
          logRow(levelOf(kind, d), kind, [line("session.transcript.log.rawLine")], {
            body: parsed === undefined ? text : `${text}\n\n${parsed}`,
          }),
        );
        break;
      }

      case "error": {
        // Not `status: {type:"incomplete", reason:"error"}`, though the library models that:
        // message status is read only from the *first* output of an assistant run, so an error
        // mid-run would be discarded entirely and render nothing. An inline part cannot be lost.
        //
        // The message is the **line**, not the body, and this is the one row where that is true: an
        // error has nothing behind it to unfold, and asking a reader to click to find out what
        // failed would be the worst possible application of the rule that hides payloads.
        emitLog(
          logRow(levelOf(kind, d), kind, [
            line("session.transcript.log.error", { message: str(d.message, "error") }),
          ]),
        );
        break;
      }

      case "permission_request": {
        // Inert and informational. Approvals do not route through the runtime at all (§8.2): the
        // pinned `PermissionPrompt` bar owns them, so no `approval`/`interrupt` part is emitted -
        // that would create a second, inline approval channel we explicitly do not want.
        //
        // A request the gate answered by itself is filed at `debug` with its answer: see
        // `automaticallyApproved`.
        emitLog(
          logRow(automatic.has(str(d.requestId)) ? AUTOMATIC_LEVEL : levelOf(kind, d), kind, [
            line("session.transcript.log.permissionRequest", { tool: str(d.tool, "tool") }),
          ], { body: bodyText(d.input) }),
        );
        break;
      }

      case "approval_resolved": {
        // A name when there is one, the id when there is not, and `?` only when there is neither -
        // the same fallback chain the row has always drawn, kept because an approval with nobody
        // attached is a real state (an auto-allow from a stored rule) and must not read as a bug.
        const who = str(d.name) || str(d.userId) || "?";
        emitLog(
          logRow(d.automatic === true ? AUTOMATIC_LEVEL : levelOf(kind, d), kind, [
            line(
              d.decision === "allow"
                ? "session.transcript.log.approvalAllowed"
                : "session.transcript.log.approvalDenied",
              ...attributedWho(who, d, { request: str(d.requestId) }),
            ),
          ], { body: d.scope === undefined ? undefined : `scope: ${str(d.scope)}` }),
        );
        break;
      }

      case "question_answered": {
        // The record the card leaves behind. The card is the live surface and disappears once the
        // stack is empty, so without this a reader scrolling back would find the question and no
        // trace of what anybody said to it.
        //
        // **`agent_question` itself renders no row.** A row for the ask plus a row for the answer
        // would show every question twice, and the ask is already on screen as the card while it
        // matters.
        const who = str(d.name) || str(d.userId) || "?";
        emitLog(
          logRow(levelOf(kind, d), kind, [
            line(
              d.outcome === "skipped"
                ? "session.transcript.log.questionSkipped"
                : "session.transcript.log.questionAnswered",
              ...attributedWho(who, d, { request: str(d.requestId) }),
            ),
          ], { body: typeof d.notes === "string" && d.notes !== "" ? d.notes : undefined }),
        );
        break;
      }

      case "permission_withdrawn": {
        // A line in the scrollback as well as the disappearance of the buttons. Somebody reading
        // back has to be able to see that the question was retired and on what grounds - the
        // absence of a prompt says nothing at all, and "nobody answered, so it was refused" is
        // exactly the thing a reader would otherwise have to guess at.
        //
        // Still never `userId` or `name`: this event exists so the record stays able to say "nobody
        // decided this", and the moment it carries an identity it cannot.
        emitLog(
          logRow(levelOf(kind, d), kind, [
            line("session.transcript.log.withdrawn", {
              request: str(d.requestId),
              reason: str(d.reason, "it can no longer be answered"),
            }),
          ], { body: d.cause === undefined ? undefined : `cause: ${str(d.cause, "withdrawn")}` }),
        );
        break;
      }

      case "binding_changed": {
        // Deliberately a line of its own rather than the inert `unknown` part the default would
        // give it. A T1 rebind **restarts the agent process**, which the design says "cannot be a
        // silent toggle" (§7.1), and a T0 model switch changes who answered every turn after it -
        // both are things a reader scrolling back needs to see at the point they happened.
        //
        // It names the destination because that is the question ("what is it running now?"), and
        // nothing else. This used to be a `status` carrying `{ tier, from, to }` as its detail,
        // which drew `[status] switched to opus` over an open block of JSON - wire shape shown back
        // to the person who had picked that model from the composer a second earlier. It is prose
        // rather than a wire phase, which is what lets it be translated at all; the model name
        // inside it is not, because that string is the machine's own and a person picked it by name.
        const to = typeof d.to === "object" && d.to !== null ? (d.to as Record<string, unknown>) : {};
        const model = str(to.model);
        // What it runs now: the model when the event named one, else the mode it moved to. The
        // from/to pair is **dropped rather than moved** - the destination is the question a reader
        // scrolling past has ("what is answering now?"), and the origin is whatever the line above
        // this one said.
        const target = model || str(to.mode);
        const restarted = d.restarted === true;
        // The *name*, never the id. The daemon resolves one before writing the event (`RebindActor`),
        // so a `by` arriving without a name is a malformed emitter, and this drops the actor rather
        // than putting `u-1` into a sentence: unattributed is honest, an id in prose only looks like
        // information. Absent is an ordinary state - a rebind whose connection never identified
        // itself has nobody to name, and so does every archive written before the field existed.
        const by = typeof d.by === "object" && d.by !== null ? (d.by as Record<string, unknown>) : {};
        const who = str(by.name);
        // Six literal keys rather than one composed from the branches: the key space is typed, so a
        // template literal would opt this out of the check that catches a renamed key at build time.
        // The attributed and unattributed forms are separate sentences rather than one with an actor
        // glued on the front, because a translator needs the whole sentence - Chinese puts the
        // subject and the verb together in a way no interpolated prefix can express.
        //
        // An unnamed target goes through `keyValues` rather than `values`, so the stand-in prose
        // ("a new binding") is translated rather than interpolated in English. See {@link LogLine}.
        // `who` only when there is one: the unattributed keys have no `{{who}}` slot, and carrying
        // an empty string into their values would put a field in the row that nothing reads.
        const values: Record<string, string> = {
          ...(target === "" ? {} : { target }),
          ...(who === "" ? {} : { who }),
        };
        const keyValues: Record<string, MessageKey> | undefined = target === ""
          ? { target: "session.transcript.bindingUnnamed" }
          : undefined;
        const pick = (key: MessageKey): LogLine => line(key, values, keyValues);
        const bindingLines = [
          who === ""
            ? restarted
              ? pick("session.transcript.bindingRestarted")
              : model !== ""
                ? pick("session.transcript.bindingSwitchedModel")
                : pick("session.transcript.bindingSwitched")
            : restarted
              ? pick("session.transcript.bindingRestartedBy")
              : model !== ""
                ? pick("session.transcript.bindingSwitchedModelBy")
                : pick("session.transcript.bindingSwitchedBy"),
        ];
        // A second sentence, and only when the transition actually dropped something: a reader told
        // nothing was lost every time stops reading the clause that matters. `lost: []` is the
        // ordinary case and rendering it invites the reader to wonder what was lost.
        if (Array.isArray(d.lost)) {
          const lost = d.lost.map((entry) => str(entry)).filter((entry) => entry !== "");
          if (lost.length > 0) {
            bindingLines.push(line("session.transcript.bindingLost", { lost: lost.join(", ") }));
          }
        }
        emitLog(logRow(levelOf(kind, d), kind, bindingLines));
        // A rebind closes the plan and usage folds, and it is a *sharper* boundary than the user turn
        // that closes them below. A T1 rebind restarts the agent process, so the context window the
        // old one was filling is gone and the next reading describes a fresh window; a T0 switch
        // changes which model is answering, so the plan after it belongs to a different agent.
        // Folding across it would write the successor's numbers into a row sitting *above* this
        // line - a transcript showing an agent's occupancy before the restart that created it.
        openPlan = undefined;
        openUsage = undefined;
        break;
      }

      case "plan": {
        // The first-class checklist that updates in place, which #236 named as the right rendering
        // and deferred. Its other judgement is kept: **the count is the summary**, because "how much
        // is left?" is the question a reader has scrolling past. It moved into `PlanPart`, where it
        // can be `[plan] 1/3` - completed over total, which is the same question answered better
        // than a bare step count can answer it.
        //
        // A plan is a **replacement, never a delta** - the protocol says so, down to "an empty
        // `entries` means the plan is now empty, not that nothing changed". So a re-sent plan
        // supersedes the one before it instead of joining it: it is folded onto the row the turn's
        // first plan created, the same relocation `tool_result` does onto its `tool_call` above.
        //
        // Appending was the alternative and it is the wrong one twice over. It fills the scrollback
        // with near-identical checklists, one per status flip on one entry - measured on
        // `origin/main`, where four plan updates produce four rows whose summaries are *character
        // for character identical* ("plan: 2 steps" four times), the differences being invisible
        // inside the disclosures. And it leaves a reader who follows the protocol's own rule - hold
        // the latest, discard the rest - scrolling to the last of them to learn what the plan is.
        //
        // Scoped to a turn, not to the session: `openPlan` is cleared at the `user_message`
        // boundary, so each turn's plan is drawn where that turn announced it. Folding across a
        // whole session would park a plan assembled at event 900 up beside the spawn banner.
        //
        // A payload whose `entries` is not a list is **not a plan**, and folding it would be the
        // one genuinely dishonest thing this case could do: coerced to `[]` - which is what
        // `Array.isArray(d.entries) ? d.entries : []` does on `origin/main`, measured as
        // `plan: 0 steps` - it renders as "the plan is now empty", so a malformed event upstream
        // would tell a reader the agent abandoned its plan. It degrades to the `unknown` part
        // instead - which is exactly what that part is for - and the last good plan is left
        // standing rather than retracted by a bug. `entries: []` still means what the protocol says
        // it means, because that *is* a list.
        if (!Array.isArray(d.entries)) {
          emitLog(unknownRow(kind, event.event.data));
          break;
        }
        const entries = planEntries(d.entries);
        if (openPlan) {
          openPlan.entries = entries;
          break;
        }
        openPlan = { entries };
        out.push(dataMessage(id(), DATA_PART.plan, openPlan));
        break;
      }

      case "usage_update": {
        // #236's row, folded. An earlier version of this branch emitted **nothing**, on the argument
        // that occupancy is a property of the session rather than scrollback content and belongs in
        // a context meter on `SessionHeader`. That argument is still true and is still not a reason
        // to render nothing: the meter does not exist, nobody is committed to building it, and
        // "invisible until someone builds a header" is a worse answer than an imperfect visible one.
        // A surface that does not exist is not a rendering.
        //
        // So the row stays, with #236's wording and its rule intact: occupancy, not a token
        // breakdown, because ACP v1 carries `used`/`size` and an optional cost and nothing finer, so
        // this says what is known rather than implying an accounting it does not have.
        //
        // What changes is the *count* of rows. A usage update is a **level**, not an occurrence, so
        // every one restates the same two numbers and appending each is the same defect the `plan`
        // case above avoids - three updates, three rows on `origin/main`, differing in the third
        // digit. It folds onto the turn's first one instead. This matters more than it looks: no
        // adapter emits `usage_update` yet, so nothing fixes how often one will arrive, and a fold
        // is the only shape that is right whether the emitter sends one per turn or one per token.
        //
        // **Cost only when the vendor sent one - a missing price is not zero** (#236's rule, and the
        // sharpest thing in it). Kept exactly as #236 wrote it, and deliberately *not* extended: an
        // earlier draft of this branch carried the last quoted cost forward across updates that
        // stopped quoting one, reasoning that `UsageCost` is cumulative so silence cannot mean free.
        // That reasoning is sound and the shape it produced is not - the row becomes one JSON object
        // mixing `used`/`size` from this update with a `cost` from an older one, with nothing saying
        // so, which is exactly the misreading #236's rule exists to prevent. Since no adapter emits
        // `usage_update` yet, an intermittent-cost emitter is speculation, and replacement is the
        // rule everywhere else in this case. A row therefore reports what its own update reported.
        //
        // **`debug`, not `info`**, and the distinction is the one `levels.ts` is built on: occupancy
        // is a *reading*, not an event. Nothing happened to the conversation when the number moved,
        // and a level that is restated every turn does not belong in the tier reserved for things a
        // reader has to account for. It stays reachable one notch down, which is all a reader
        // watching a context window fill up needs, and #236's real home for it - a meter on
        // `SessionHeader` - is unaffected by where this sits.
        const detail: Record<string, unknown> = { used: d.used, size: d.size };
        if (d.cost !== undefined) detail.cost = d.cost;
        const usage = line("session.transcript.log.usage", {
          used: str(d.used, "?"),
          size: str(d.size, "?"),
        });
        const body = bodyText(detail);
        if (openUsage) {
          openUsage.lines = [usage];
          // `delete` rather than assigning `undefined`, because `body` is an optional property under
          // `exactOptionalPropertyTypes`: an emitter that stops quoting numbers must leave the row
          // with no disclosure, not with one that opens onto nothing.
          if (body === undefined) delete openUsage.body;
          else openUsage.body = body;
          break;
        }
        openUsage = {
          level: "debug",
          kind,
          lines: [usage],
          ...(body === undefined ? {} : { body }),
        };
        emitLog(openUsage);
        break;
      }

      case "state_update": {
        // **Nothing in the scrollback, deliberately.** Where the agent's foreground work is
        // (`running` / `requires_action` / `idle`) is *session state*, not conversation: it is
        // asked once, on attach, and answered continuously, where a transcript line is written
        // once and read forever. Drawing an edge per turn would put two lines of chrome between
        // every message and its reply, and it would be the second place a reader learns the
        // session is busy - the spinner is the first.
        //
        // A state belongs on the session surface, not in the scrollback - and to be precise about
        // what exists today rather than what is planned: the daemon **does** emit these now (one
        // `Lifecycle` per session, on `kax_daemon::session::Session`, published into the numbered
        // stream), and **no surface consumes them yet**. So this case is not a placeholder for an
        // event that does not exist; it is the deliberate decision that the scrollback is not that
        // surface, and it keeps the `never` below a build fence so a first-class event cannot
        // degrade to `unknown`. See `crates/kax-protocol/src/lifecycle.rs`.
        break;
      }

      case "agent_thought_chunk": {
        // Reasoning fragments are live activity only.
        break;
      }

      case "goal":
      case "loop": {
        // **Standing automation is session state, not scrollback**, for the reason `state_update`
        // above gives and one more of its own: these are *replacements*, re-published on every turn
        // end as the counters move. A long goal would therefore write a hundred near-identical rows
        // into the transcript, each superseding the last, and the reader would scroll through the
        // history of a progress bar.
        //
        // The surface is the strip above the composer, which folds the array to the newest event —
        // the same bargain `AgentBoard` already makes for `plan`. The *turns* the engine causes are
        // in the scrollback, where they belong: they arrive as real `user_message`s carrying
        // `origin`, so they open rounds and are attributable without any of this being drawn twice.
        //
        // Named rather than left to `default` so the `never` fence below still covers every kind.
        break;
      }

      case "mcp_status": {
        // Session inventory, not scrollback, by the same reasoning as `goal`/`loop`: a replacement
        // roster that codex re-publishes as each server comes up. Folded by `mcpStatusOf` for the
        // strip above the composer and the MCP column in the right group.
        break;
      }

      case "subagent": {
        // **Not a row of this transcript.** A snapshot of one subagent, re-sent on every step it
        // takes and tagged with its `subagentId`, so the filter at the top has already dropped it;
        // named so the `never` fence below still covers every kind. Its surfaces are the
        // subagent's own panel and the session's agent list, which fold it to the newest per id.
        break;
      }

      case "pr": {
        // **No row yet, deliberately.** The event exists so a session's pull requests are
        // *available*; rendering them is the consumer's job, and the consumer is not this file.
        // Two are already planned and both read the event rather than the transcript: the
        // session Summary's git section and the git plugin, which read `PrData` off the event
        // stream. Drawing a row here as well would put the same PR on the screen twice, in the
        // one place (scrollback) that the design moved the git context *out* of.
        //
        // Named rather than left to `default` so the `never` fence below still covers every kind.
        // See `store/session-prs.ts`, which is the surface that does read it today.
        break;
      }

      case "agent_question": {
        // **No row, on purpose.** The card above the composer is the live surface for as long as
        // the question is open, and `question_answered` leaves the record afterwards. A row here
        // would show every question twice — once as the card and once as scrollback — and the copy
        // in the scrollback would be the one nobody can answer.
        break;
      }

      default: {
        // Exhaustive today; the annotation is what fails the build if `EventKind` grows. The
        // branch still runs, so an unknown kind off the wire degrades to an inert part instead of
        // vanishing (which is what `TranscriptView` does today, printing the bare kind).
        const exhaustive: never = kind;
        emitLog(unknownRow(String(exhaustive), event.event.data));
        break;
      }
    }
  });

  return out;
}

/**
 * How deep {@link equivalent} will walk before it gives up and answers "different".
 *
 * A cap rather than a cycle set, because the answer only has to be *safe*: everything this
 * compares is either a message this file built (two or three levels) or a value lifted straight
 * off the event, where the identity fast path settles it at the first node. Answering "different"
 * below the cap costs one unnecessary re-render; a `visited` set would cost an allocation on every
 * message of every event to insure against a shape the wire cannot produce.
 */
const MAX_EQUIVALENT_DEPTH = 8;

/**
 * Structural equality with an identity fast path at **every** node, and deliberately conservative
 * everywhere else: it may answer "different" for equal values, but never "equal" for different
 * ones, because the caller uses it to decide whether the *old* object may stay on screen.
 *
 * Cheap in practice rather than by luck: every leaf a message carries is either a primitive or a
 * value taken straight off the event object (`detail`, `input`, `parsed`, the raw `data`), so the
 * only nodes that recurse are the wrappers this file builds - one or two levels - and everything
 * under them short-circuits on `===`.
 *
 * Only plain objects and arrays are walked. Anything else - a `Date`, a `Map`, a class instance -
 * is compared by identity alone: those carry their contents somewhere `Object.keys` cannot see, so
 * walking them would report two *different* values as equal. Nothing off the wire is anything but
 * JSON, so this costs nothing today and cannot be wrong tomorrow.
 */
function equivalent(a: unknown, b: unknown, depth = 0): boolean {
  if (a === b) return true;
  if (depth >= MAX_EQUIVALENT_DEPTH) return false;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) if (!equivalent(a[i], b[i], depth + 1)) return false;
    return true;
  }
  if (!isPlainObject(a) || !isPlainObject(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
    if (!equivalent(left[key], right[key], depth + 1)) return false;
  }
  return true;
}

function isPlainObject(value: object): boolean {
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * `eventsToMessages`, but the messages that did not change keep the object they had.
 *
 * This exists because of where the conversion cost actually lands. `eventsToMessages` itself is
 * cheap (sub-millisecond at 5,000 events); what is expensive is what assistant-ui does downstream.
 * `useExternalMessageConverter` caches on the **identity** of the objects handed to it - three
 * WeakMaps keyed on the converter message (`callbackCache`), on a chunk's first output
 * (`chunkCache`) and on the chunk itself (`converterCache`), the last two additionally guarded by
 * a `shallowArrayEqual` over those same objects. A fresh object per message per call misses all
 * three, so `fromThreadMessageLike` re-runs for the entire transcript on every streamed token.
 *
 * The conversion is still whole-array - it has to be, for tool pairing and id uniqueness (see the
 * header) - and the result is always structurally exactly `eventsToMessages(events, sessionId)`.
 * Only the object *identities* are carried over, for the entries that are unchanged.
 *
 * One memo per mounted transcript: it holds the previous result, so sharing one across two
 * transcripts would make each invalidate the other's cache.
 */
function isPureTailAppendable(event: SessionEventMsg): boolean {
  if (isSubagentEvent(event)) return false;
  const kind = event.event.kind;
  if (kind === "assistant_text" || kind === "agent_thought_chunk") return true;
  if (kind === "status") {
    const d = dataOf(event);
    return (
      d.structured === undefined
      && (d.phase === THINKING_PHASE || d.phase === THINKING_HEARTBEAT_PHASE || d.phase === "responding")
    );
  }
  return false;
}

function findLastOpenUserIndex(
  messages: readonly ConverterMessage[],
  events: readonly SessionEventMsg[],
): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === "user") {
      const custom = (msg as ThreadMessageLike).metadata?.custom as Record<string, unknown> | undefined;
      const round = custom?.["round"] as KaxRoundSpan | undefined;
      if (round !== undefined && round.promptIndex !== undefined) {
        const promptEvent = events[round.promptIndex];
        if (promptEvent !== undefined && promptEvent.seq !== OUT_OF_BAND_SEQ) return i;
      }
    }
  }
  return -1;
}

export function createMessageMemo(): (
  events: readonly SessionEventMsg[],
  sessionId: string,
  minLevel?: LogLevel,
) => ConverterMessage[] {
  let lastEvents: readonly SessionEventMsg[] | undefined;
  let lastSessionId: string | undefined;
  let lastMinLevel: LogLevel | undefined;
  let lastResult: ConverterMessage[] = [];
  let lastMaxSeq = Number.NEGATIVE_INFINITY;
  let lastOpenUserIdx = -1;

  return (events, sessionId, minLevel = DEFAULT_LOG_LEVEL) => {
    // `minLevel` is part of the key, not just of the conversion: a reader who lowers the level is
    // asking for rows this memo's previous result does not contain, and returning it would leave the
    // setting apparently dead until the next event arrived.
    if (lastEvents === events && lastSessionId === sessionId && lastMinLevel === minLevel) {
      return lastResult;
    }

    // Incremental fast path for streaming tail appends (`assistant_text`, `agent_thought_chunk`,
    // and live silent thinking/responding `status` frames) with strictly advancing `seq`.
    // Preserves bit-for-bit structural equivalence with `eventsToMessages`, including updating
    // the open round's `endedAt` timestamp on the last user prompt.
    if (
      lastEvents !== undefined
      && lastSessionId === sessionId
      && lastMinLevel === minLevel
      && events.length > lastEvents.length
    ) {
      let canAppend = true;
      let runningMaxSeq = lastMaxSeq;
      for (let i = lastEvents.length; i < events.length; i += 1) {
        const e = events[i]!;
        if (!isPureTailAppendable(e) || e.seq === OUT_OF_BAND_SEQ || !(e.seq > runningMaxSeq)) {
          canAppend = false;
          break;
        }
        runningMaxSeq = e.seq;
      }
      if (canAppend) {
        for (let i = 0; i < lastEvents.length; i += 1) {
          if (events[i] !== lastEvents[i]) {
            canAppend = false;
            break;
          }
        }
      }
      if (canAppend) {
        const next = lastResult.slice();
        const latestTs = events[events.length - 1]!.ts;
        if (lastOpenUserIdx >= 0 && lastOpenUserIdx < next.length) {
          const userMsg = next[lastOpenUserIdx] as ThreadMessageLike;
          const custom = userMsg.metadata?.custom as Record<string, unknown> | undefined;
          const round = custom?.["round"] as KaxRoundSpan | undefined;
          if (round !== undefined && round.endedAt !== latestTs) {
            next[lastOpenUserIdx] = {
              ...userMsg,
              metadata: {
                ...userMsg.metadata,
                custom: {
                  ...custom,
                  round: { ...round, endedAt: latestTs },
                },
              },
            };
          }
        }
        for (let i = lastEvents.length; i < events.length; i += 1) {
          const e = events[i]!;
          if (e.event.kind === "assistant_text") {
            const d = dataOf(e);
            next.push(
              assistantMessage(`${sessionId}:${e.seq}:0`, [
                { type: "text", text: str(d.text), providerMetadata: { kax: { sourceSeq: e.seq } } },
              ]),
            );
          }
        }
        lastEvents = events;
        lastMaxSeq = runningMaxSeq;
        lastResult = next;
        return next;
      }
    }

    const next = eventsToMessages(events, sessionId, minLevel);
    // A different session is a different id namespace; nothing from the previous one can match,
    // and reusing across it would be wrong rather than merely wasteful.
    if (lastSessionId === sessionId) {
      const shared = Math.min(next.length, lastResult.length);
      for (let i = 0; i < shared; i += 1) {
        const previous = lastResult[i]!;
        if (equivalent(previous, next[i])) next[i] = previous;
      }
    }
    let maxSeq = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < events.length; i += 1) {
      const s = events[i]!.seq;
      if (s > maxSeq) maxSeq = s;
    }
    lastEvents = events;
    lastSessionId = sessionId;
    lastMinLevel = minLevel;
    lastResult = next;
    lastMaxSeq = maxSeq;
    // `events` filtered of subagent events matches `round.promptIndex`; when any subagent event
    // exists, compute the open user index against the filtered sequence to stay exact.
    const nonSubagent = events.some((e) => isSubagentEvent(e)) ? events.filter((e) => !isSubagentEvent(e)) : events;
    lastOpenUserIdx = findLastOpenUserIndex(next, nonSubagent);
    return next;
  };
}
