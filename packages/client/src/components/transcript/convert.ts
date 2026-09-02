import { OUT_OF_BAND_SEQ, type MentionRef, type SessionEventMsg } from "@cadre/protocol";
import type { ThreadMessageLike } from "@assistant-ui/react";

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
 * - **Three kinds emit fewer messages than events.** A run of `agent_thought_chunk` is one entry, and
 *   `plan` and `usage_update` each fold onto the turn's first one, because a plan and an occupancy
 *   reading are complete every time they are sent. So message count does not track event count -
 *   which `tool_result` folding already made true, and these make true per turn.
 * - **Every `data-*` part needs a renderer.** `status`, `transcript_line`, `error`,
 *   `permission_request`, `approval_resolved` and `plan` carry no visible text of their own, and
 *   neither does `user_message` attribution: the phase that mounts this must register a component
 *   per `DATA_PART` entry and read `metadata.custom.author`, or those lines render as nothing.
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
 * `data-*` part types. `status`, `transcript_line`, `error`, `permission_request` and
 * `approval_resolved` have no first-class assistant-ui concept, so each becomes an inert data part
 * the renderer can style. The library strips the `data-` prefix, so a renderer matches on the
 * remainder (e.g. `cadre-status`).
 *
 * `thinking` is the one entry that is not a kind off the wire: it is a *run* of thinking statuses
 * gathered into one message (see {@link CadreThinkingData}), because assistant-ui renders per
 * message and no part component can join two of them.
 */
export const DATA_PART = {
  status: "data-cadre-status",
  thinking: "data-cadre-thinking",
  transcriptLine: "data-cadre-transcript-line",
  error: "data-cadre-error",
  permissionRequest: "data-cadre-permission-request",
  approvalResolved: "data-cadre-approval-resolved",
  permissionWithdrawn: "data-cadre-permission-withdrawn",
  bindingChanged: "data-cadre-binding-changed",
  timeDivider: "data-cadre-time-divider",
  plan: "data-cadre-plan",
  unknown: "data-cadre-unknown",
} as const;

/**
 * `structured` and `reason` are the *degradation* half of a status, and dropping them was defect #93.
 *
 * A `pty` binding with no transcript to tail emits
 * `status { phase: "running", structured: false, reason: … }` precisely so the silence is explained
 * (`adapter/src/pty/adapter.ts`) - and this converter used to keep `phase` and `detail` and discard
 * the rest, so the client rendered `[status] running` over a chat view that would stay empty for the
 * life of the session, with a perfectly healthy terminal beside it. The reason is the whole message.
 */
export type CadreStatusData = { phase: string; detail?: unknown; structured?: boolean; reason?: string };

/**
 * One contiguous run of a model's reasoning, as a single message.
 *
 * Thinking is not a kind of its own: both mirror normalizers turn a `thinking` content block into
 * `status { phase: "thinking", detail: <the text> }`, and a turn emits a dozen of them. One message
 * per event put a dozen `[status] thinking …` rows between two sentences of conversation, so the
 * reasoning buried the thing it was reasoning about.
 *
 * `segments` rather than one joined string because the joins are the renderer's business, and
 * because the count is the honest thing to put on the collapsed row. `startedAt`/`endedAt` are the
 * `ts` of the run's first and last event *in transcript order* - the span the reasoning is stamped
 * with, which is all that can be claimed: nothing on the wire says when the model started or
 * stopped thinking. An out-of-order insert can therefore leave `startedAt` after `endedAt`, and the
 * renderer omits a duration it cannot make sense of rather than printing a negative one.
 */
export type CadreThinkingData = { segments: string[]; startedAt: string; endedAt: string };
export type CadreTranscriptLineData = { text: string; parsed?: unknown };
export type CadreErrorData = { message: string };
/** Informational only - the interactive approval lives in the pinned `PermissionPrompt` (§8.2). */
export type CadrePermissionRequestData = { requestId: string; tool: string; input?: unknown };
export type CadreApprovalResolvedData = {
  requestId: string;
  userId: string;
  name: string;
  decision: string;
  scope?: string;
};
/**
 * A request nobody decided, and why. Never `userId` or `name`: this event exists because the record
 * has to stay able to say "nobody decided this", and the moment it carries an identity it cannot.
 */
export type CadrePermissionWithdrawnData = { requestId: string; cause: string; reason: string };

/**
 * A rebind, as one line of prose: what the session runs now, and anything the move gave up.
 *
 * Deliberately no longer a `status`. `StatusPart` prints a `[status]` marker and folds a `detail`
 * into a JSON disclosure, so the commonest rebind of all - a person picking another model from the
 * composer a second earlier - came back at them as a marker over a block of wire shape. Nobody
 * needs to be shown the payload of a change they just made.
 *
 * The from/to pair is **dropped rather than moved**: the destination is the question a reader
 * scrolling past has ("what is answering now?"), and the origin is whatever the line above this one
 * said. `lost` stays, as words rather than as an array, because "the transition dropped something"
 * is not a detail a reader can be expected to go looking for.
 */
export type CadreBindingChangedData = {
  /** What it runs now: the model when the event named one, else the mode it moved to. */
  target: string;
  /** Whether `target` is a model. "Switched model to pty" would be a lie about a mode change. */
  isModel: boolean;
  /** True when the agent process was torn down and started again (every tier above T0). */
  restarted: boolean;
  /** What the tier gave up, present only when it gave up something. */
  lost?: string[];
  /**
   * The display name of whoever asked for it, or absent when nobody can be named.
   *
   * A name and not an id, which is the whole reason this is a `string` rather than the wire's
   * `{ userId, name }` pair: the only thing the line does with it is put it in a sentence, and
   * `u-1 switched the model to opus` is a row that tells a reader nothing they can use. The daemon
   * resolves the name before the event is written (`RebindActor`), so an id arriving without one is
   * a malformed emitter and degrades to **unattributed** rather than to the id.
   *
   * Absent is an ordinary state, not a failure. A rebind whose connection never identified itself
   * has nobody to name, and so does every archive written before the field existed — the event is
   * archived, and a reader opening one of those still gets the line, just without the actor.
   */
  by?: string;
};

/**
 * A centred time separator between two runs of conversation.
 *
 * **An instant and a flag, never words.** Formatting one needs the reader's locale *and* their
 * timezone, and neither belongs in the message stream: the converter is shared by everything that
 * renders a transcript, including an archive decrypted in a browser thousands of miles from where
 * it was written, and two readers must be able to get different dividers out of identical bytes.
 * `TimeDividerPart` is what turns this into "Yesterday 4:12 PM" or "昨天 16:12".
 *
 * `dayChanged` is carried rather than re-derived because the *decision* was made here, against the
 * message before this one, and the renderer cannot see that message. Without it the renderer would
 * have to guess from `at` alone whether the day was the trigger, and a divider drawn an hour after
 * the previous message on the same day would print a date it was never asked to print.
 */
export type CadreTimeDividerData = {
  /** The `ts` of the message this divider sits above — when the run below it began. */
  at: string;
  /** True when the calendar day changed; false for a long gap within one day. */
  dayChanged: boolean;
};

/**
 * How long a silence has to be before a transcript admits to it, in ms.
 *
 * **An hour, where a messaging app would use half of one, and the difference is what a turn is
 * here.** In a chat app the gap between two messages is a person deciding when to reply, and thirty
 * minutes of that is already unusual. In CADRE it is very often an agent *working* — a build, a full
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
export type CadrePlanEntry = { content: string; status: string; priority: string };
/** A whole plan. Always complete - see the `plan` case for why it replaces rather than appends. */
export type CadrePlanData = { entries: CadrePlanEntry[] };
export type CadreUnknownData = { kind: string; data: unknown };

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
 * to nine of them per turn were measured in `cadre-claude-sdk`'s recorded fixtures, so left alone
 * they are five to nine `[status] thinking_tokens` rows in the chat: the wall this view was cleaned
 * up to remove, arriving from the one code path the clean-up never covered.
 *
 * They are not noise, though, they are *early*: they land before the `thinking` block does, which
 * makes them the only thing that can say "thinking" during the pause before the model has produced
 * a sentence to quote. So {@link isThinkingHeartbeat} hands them to the activity line, which already
 * distinguishes `Thinking…` from `Thinking… <words>`, while the chat draws nothing for them - by the
 * general rule in {@link saysOnlyItsName} rather than by a clause about this phase.
 */
export const THINKING_HEARTBEAT_PHASE = "thinking_tokens";

/**
 * The phases whose bare form is still worth a row of its own.
 *
 * Everything else that says nothing but its own name is vendor machinery - see
 * {@link saysOnlyItsName}. These two are the exceptions because the *name is the event*: a
 * compaction happened, or the process ended, and a reader scrolling back needs to see the point
 * where it did even when the emitter attached no words. `exited` in particular carries its
 * `exitCode` in a field `CadreStatusData` has never modelled, so suppressing it would hide the end
 * of a session and not merely the summary of one.
 */
export const KEPT_BARE_PHASES: ReadonlySet<string> = new Set(["exited", "compact_summary"]);

/**
 * Whether a status would draw `[status] <phase>` and nothing else.
 *
 * `status` is also the wire's *unknown event* bucket, deliberately: every normalizer turns a
 * lifecycle frame it has no first-class event for into a status stamped with the vendor's own name
 * for it, so the information survives a version skew instead of being dropped. That is right for
 * the wire and wrong for the chat - `claude` alone sends `init`, `hook_started` and `hook_response`
 * on an ordinary turn, and this repo runs hooks, so the pairs arrive again and again. What the
 * reader got was a column of raw wire names between their question and its answer.
 *
 * So the rule is about content rather than a list of names to hide: a status carrying `detail`,
 * `structured` or a `reason` has something a human can read and is drawn; one carrying only a phase
 * is machinery and is not. A list would have to grow by one entry per vendor release, and the entry
 * would always be added *after* somebody saw the noise.
 */
export function saysOnlyItsName(d: Record<string, unknown>): boolean {
  if (KEPT_BARE_PHASES.has(str(d.phase))) return false;
  return (
    !carriesDetail(d.detail) &&
    d.structured === undefined &&
    !(typeof d.reason === "string" && d.reason.trim().length > 0)
  );
}

/**
 * Whether a status's `detail` is content rather than the appearance of it.
 *
 * A string that does not `trim()` is the case worth naming: `StatusPart` renders it literally, so
 * `detail: "   "` draws `[status] thinking` followed by three spaces - the same empty row the rule
 * above exists to remove, wearing a field that makes it look occupied. Non-strings are taken at
 * face value, because `prettyJson` turns even `{}` into something a reader can see.
 */
function carriesDetail(detail: unknown): boolean {
  if (detail === undefined || detail === null) return false;
  return typeof detail === "string" ? detail.trim().length > 0 : true;
}

/** Author of a `user_message`; multi-human attribution has no first-class concept (§8.1). */
export type CadreAuthor = { userId: string; name: string };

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
export type CadreRoundSpan = {
  /** The prompt's own instant — when the round began. */
  startedAt: string;
  /** The last in-band instant in the round. Equal to `startedAt` until something answers. */
  endedAt: string;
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
  outcome?: CadreRoundOutcome;
};

/**
 * {@link CadreRoundSpan.outcome}. Three words, from nine {@link StopReason}s — plus `unknown`.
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
export type CadreRoundOutcome = "done" | "cancelled" | "failed" | "unknown";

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
 * {@link CadreRoundOutcome} for why the two must not collapse.
 */
export function roundOutcomeOf(stopReason: string | undefined): CadreRoundOutcome | undefined {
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
export type CadreSentPayload = { fullText: string; injected: { kind: string; chars: number }[] };

/**
 * The people a turn named, when it named any — and therefore whether the agent ever saw it.
 *
 * Not a rendering hint. A turn carrying these was **held**: logged for the humans and deliberately
 * never handed to the model, so a bubble that draws it like every other turn tells the reader the
 * agent knows something it does not.
 */
export type CadreMentions = MentionRef[];

/** `toolName` for a tool result whose `tool_call` never arrived - the name is genuinely unknown. */
export const UNKNOWN_TOOL_NAME = "unknown";

/** Marks a synthesized call part that exists only to carry an orphaned result. */
const ORPHAN_METADATA = { cadre: { orphanResult: true } };

type ToolCallPartDraft = {
  type: "tool-call";
  toolCallId: string;
  toolName: string;
  argsText: string;
  result?: unknown;
  isError?: boolean;
  providerMetadata?: { readonly [provider: string]: { readonly [key: string]: boolean } };
};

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
  pendingResult?: { result: unknown; isError: boolean };
  /** Paired and correlated as usual, but never rendered. See {@link HIDDEN_TOOLS}. */
  hidden?: boolean;
};

/**
 * Tool calls that are correlated but not drawn, because something else already draws them better.
 *
 * `TodoWrite` is the whole list: the adapter emits a `plan` event beside the call
 * (`crates/cadre-adapter/src/claude/normalize.rs`), `PlanPart` renders that as a checklist, and the
 * raw call would put the same todos on screen a second time as a wall of JSON.
 *
 * Suppression is **rendering-only** — the call keeps its record, its id and its result, so the
 * pairing in `takeCall` is unchanged and a future tool that reads the transcript sees what really
 * happened. Dropping the events in pass 1 instead would let an unrelated id-less result pair with
 * the wrong call.
 *
 * **Conditional on the replacement actually existing.** Hiding a `TodoWrite` unconditionally would
 * delete the list rather than redraw it in the two cases where no `plan` was emitted beside it: a
 * daemon older than that emitter (skew is the documented contract for every additive change), and
 * a malformed `todos` the normalizer declines to promote rather than publish as an empty plan. So
 * a call is hidden only when its *own* promotion arrived — see {@link promotedTodoWrites}.
 */
const HIDDEN_TOOLS = new Set(["TodoWrite"]);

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
function uniqueToolCallId(preferred: string, seq: number, used: Set<string>): string {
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
function planEntries(value: readonly unknown[]): CadrePlanEntry[] {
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
 * two ways depending on how CADRE happened to be watching the agent. They differ in *granularity*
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
  let verdict: CadreRoundOutcome | undefined;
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
    if (event.event.kind === "user_message") {
      if (open !== undefined && last !== undefined) ends.set(open, { endedAt: last, outcome: verdict });
      open = index;
      last = event.ts;
      verdict = undefined;
      continue;
    }
    if (open !== undefined) last = event.ts;
    // The round's own verdict, straight off the lifecycle stream. See `verdict` above for why a
    // non-idle edge clears it rather than being ignored.
    if (open !== undefined && event.event.kind === "state_update") {
      const data = dataOf(event);
      verdict = data.state === "idle" ? roundOutcomeOf(str(data.stopReason) || undefined) : undefined;
    }
  }
  // The round still open at the end of the transcript, which for a live session is the one running.
  if (open !== undefined && last !== undefined) ends.set(open, { endedAt: last, outcome: verdict });
  return ends;
}

/** What {@link roundEndStamps} knows about a round, keyed on the prompt's event index. */
type RoundClose = { endedAt: string; outcome: CadreRoundOutcome | undefined };

export function eventsToMessages(events: readonly SessionEventMsg[], sessionId: string): ConverterMessage[] {
  const out: ConverterMessage[] = [];
  const usedIds = new Set<string>();
  const usedToolCallIds = new Set<string>();

  // Pass 1 - index every tool call before emitting anything, so a result that arrives *before*
  // its call (out-of-order seq) still pairs instead of being reported as an orphan.
  const recordByIndex = new Map<number, CallRecord>();
  const callsByWireId = new Map<string, CallRecord[]>();
  const promoted = promotedTodoWrites(events);
  events.forEach((event, index) => {
    if (event.event.kind !== "tool_call") return;
    const data = dataOf(event);
    const wireId = rawToolCallId(data);
    const record: CallRecord = {
      toolCallId: uniqueToolCallId(wireId ?? `cadre-tool:${sessionId}:${event.seq}`, event.seq, usedToolCallIds),
      runId: -1,
      consumed: false,
      hidden: typeof data.name === "string" && HIDDEN_TOOLS.has(data.name) && promoted.has(index),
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
   * both of these overwrite. Reasoning accumulates instead, and does it in `thinkingRun` above.
   */
  let openPlan: CadrePlanData | undefined;
  let openUsage: CadreStatusData | undefined;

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
    const candidates = callsByWireId.get(wireId)?.filter((c) => !c.consumed) ?? [];
    const record =
      candidates.find((c) => c.part && c.runId === runId) ??
      candidates.find((c) => c.part) ??
      candidates.find((c) => !c.part);
    if (record) record.consumed = true;
    return record;
  };

  /**
   * The thinking run currently open, or `undefined` between runs.
   *
   * Contiguous only: **anything** that is not another thinking status closes it, so reasoning that
   * resumes after a tool call becomes a second block rather than being spliced onto the first
   * across the work it was reasoning about.
   *
   * The run's message is pushed when it opens and then *mutated* as segments arrive, which is safe
   * for exactly one reason: `eventsToMessages` allocates every object it returns on every call, so
   * nothing `createMessageMemo` is still holding from the previous call is aliased by this. The
   * message keeps the **first** event's id, so a run growing mid-stream does not churn it - the one
   * thing that moves it is a late, lower-`seq` thinking event inserted at the head of the run,
   * which is the same caveat `makeId` records for the library's chunking.
   *
   * A *continuing* event emits no message but still takes an id, which is thrown away. That looks
   * like waste and is the opposite: `makeId` disambiguates two events sharing a `seq` by the order
   * they consume ids, so a run that stopped consuming them would make its own boundaries visible in
   * *other* messages' ids. Given `[thought(0), thought(2), compacting(2)]` the notice is `:2:0`;
   * insert any non-thinking event at `seq 1` and the second thought becomes a run head, takes
   * `:2:0` for itself and renumbers the untouched notice to `:2:1`, dropping its cached state for a
   * reason that has nothing to do with it. Reserving the slot keeps every non-thinking message on
   * exactly the id it would have had if this gathering did not exist.
   */
  let thinkingRun: CadreThinkingData | undefined;

  /**
   * When the last thing somebody *said* was said — the left-hand side of every gap measurement.
   *
   * Moved only by an {@link utterance}, so a burst of tool calls between two sentences does not
   * quietly reset the clock and hide the hour that passed across them.
   *
   * `undefined` until the transcript's first words, which is what leaves the very first message
   * without a divider above it. That is a decision and not an omission: a separator separates, and
   * above the first message there is nothing on the other side to separate from. The alternative — a
   * "Today" pinned to the top of every transcript — spends a row saying nothing in the commonest
   * case of all, a session being read while it is still running.
   */
  let lastSpokenAt: number | undefined;

  events.forEach((event, index) => {
    const { kind } = event.event;
    const d = dataOf(event);
    const id = (): string => makeId(sessionId, event.seq, usedIds);

    /**
     * Emit a separator above this event's message, if the silence before it earns one.
     *
     * **Called from the `user_message` and `assistant_text` cases and nowhere else, and that call
     * list is the definition of "a message" for separator purposes.** Everything else a transcript
     * carries is machinery around somebody's words — a status row, a plan checklist, a usage
     * reading, reasoning, and above all a tool call and its result. Let machinery anchor a divider
     * and a slow `cargo build` gets one wedged between the call and the output of that same call,
     * which is not two runs of conversation but one thing cut in half.
     *
     * Called immediately before each of those cases pushes its own message, which is what makes two
     * dividers in a row — and a divider with nothing under it — unreachable rather than unlikely.
     *
     * `words` has to trim non-empty, and that is not fastidiousness: `fromThreadMessageLike` drops a
     * text part whose text does not trim, so a whitespace-only `assistant_text` is a message that is
     * never drawn. Anchoring on one would leave a divider timestamped from something the reader
     * cannot see, which is the single way this design could put a separator above nothing.
     *
     * The id is built here rather than taken from `makeId`, and the difference matters. `makeId`
     * hands out `${sessionId}:${seq}:${partIndex}` from a shared set, so an extra draw would
     * renumber every later message that shares a `seq` — the same churn `thinkingRun` reserves a
     * slot to avoid. `cadre-time:` is a namespace of its own, one per event, so the messages are
     * numbered exactly as they would be if separators did not exist.
     */
    const separate = (words: string): void => {
      if (words.trim().length === 0) return;
      const at = Date.parse(event.ts);
      // An unparseable `ts` is not a boundary. Silently measuring from `NaN` would either draw a
      // divider on every event or on none, and both are worse than leaving the run unsplit.
      if (Number.isNaN(at)) return;
      const previous = lastSpokenAt;
      lastSpokenAt = at;
      if (previous === undefined) return;
      const dayChanged = dayKey(previous) !== dayKey(at);
      // The day is its own trigger, independent of the gap: two messages ten minutes either side of
      // midnight are not a continuous run, however close together the clock says they are.
      if (!dayChanged && at - previous <= TIME_DIVIDER_GAP_MS) return;
      // A transcript delivered out of order can put a lower `ts` after a higher one; `at - previous`
      // is then negative and no gap divider is drawn, which is the right answer. A *day* divider
      // still is, because the day genuinely differs and saying so beats silence.
      out.push(
        dataMessage(`cadre-time:${sessionId}:${event.seq}`, DATA_PART.timeDivider, {
          at: event.ts,
          dayChanged,
        } satisfies CadreTimeDividerData),
      );
    };

    // Anything at all closes the open reasoning block: text, a tool call, another status, the next
    // turn. Reasoning resumed after the agent did something is a *second* thought, and gluing it
    // onto the first would produce a paragraph the model never wrote in one piece.
    //
    // The run keeps its *first* member's id - what the library itself does to a chunked message,
    // and what stops every arriving token from re-keying the row under the reader. A folded row's
    // id therefore follows the earliest event in the fold, so a late, lower-`seq` member re-keys it
    // (one remount of one row, on out-of-order delivery only). Accepted rather than overlooked: it
    // is inherent to folding, `tool_result` folding onto its call has the same property, and the
    // alternative - keying on the newest member - would re-key on *every* streamed chunk instead.
    const piece = thinkingPiece(kind, d);
    if (piece === undefined) {
      thinkingRun = undefined;
    } else if (thinkingRun) {
      id();
      if (piece.continues) thinkingRun.segments[thinkingRun.segments.length - 1] += piece.text;
      else thinkingRun.segments.push(piece.text);
      thinkingRun.endedAt = event.ts;
      return;
    } else {
      thinkingRun = { segments: [piece.text], startedAt: event.ts, endedAt: event.ts };
      out.push(dataMessage(id(), DATA_PART.thinking, thinkingRun));
      return;
    }

    switch (kind) {
      case "assistant_text": {
        separate(str(d.text));
        out.push(assistantMessage(id(), [{ type: "text", text: str(d.text) }]));
        break;
      }

      case "tool_call": {
        const record = recordByIndex.get(index);
        // Unreachable: pass 1 records every tool_call. Guarded rather than asserted.
        if (!record) break;
        const part: ToolCallPartDraft = {
          type: "tool-call",
          toolCallId: record.toolCallId,
          toolName: str(d.name, "tool"),
          argsText: jsonText(d.input),
        };
        if (record.pendingResult) {
          part.result = record.pendingResult.result;
          part.isError = record.pendingResult.isError;
        }
        record.part = part;
        record.runId = runId;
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
        const result = d.output === undefined ? "" : d.output;
        const isError = d.isError === true;
        const wireId = rawToolCallId(d);
        const record = takeCall(wireId);

        if (!record) {
          // Orphan: no call to fold into, and a bare `{role:"tool"}` message would be silently
          // dropped by the library. Synthesize a call part so the output still renders.
          const part: ToolCallPartDraft = {
            type: "tool-call",
            toolCallId: uniqueToolCallId(wireId ?? `cadre-tool:${sessionId}:${event.seq}`, event.seq, usedToolCallIds),
            toolName: UNKNOWN_TOOL_NAME,
            argsText: "",
            result,
            isError,
            providerMetadata: ORPHAN_METADATA,
          };
          out.push(assistantMessage(id(), [part]));
          break;
        }

        // Its call was never drawn, so a `{role: "tool"}` message here would reference a part that
        // is not in `out` and be dropped anyway. Consumed, and that is all.
        if (record.hidden) break;

        if (!record.part) {
          // The call is later in the array; attach the result when it is emitted.
          record.pendingResult = { result, isError };
          break;
        }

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
        separate(str(d.text));
        const author: CadreAuthor = { userId: str(d.userId), name: str(d.name) };
        const custom: Record<string, unknown> = { author };
        // The span of the round this prompt opens. Always present, because every prompt opens a
        // round - `endedAt` falls back to the prompt's own instant while nothing has answered it.
        // See {@link CadreRoundSpan} for why it lives here rather than on the agent's messages.
        const close = roundEnds.get(index);
        custom["round"] = {
          startedAt: event.ts,
          endedAt: close?.endedAt ?? event.ts,
          // Spread rather than always written: a round with no lifecycle edge behind it must carry
          // no `outcome` key at all, so an archive from before this landed and a live round still
          // running are the same shape to every reader.
          ...(close?.outcome === undefined ? {} : { outcome: close.outcome }),
        } satisfies CadreRoundSpan;
        // `fullText` is present only when the payload sent to the model differed from what the
        // person typed - a slash command expanded, or a whole AGENTS.md prepended. Carrying it
        // lets the bubble show the human's words while the transcript still holds, exactly, what
        // the agent received. `injected` may legitimately be empty: a rewritten slash command
        // strips nothing, so the toggle must not be gated on it.
        if (typeof d.fullText === "string" && d.fullText.length > 0) {
          custom["sent"] = {
            fullText: d.fullText,
            injected: Array.isArray(d.injected) ? (d.injected as CadreSentPayload["injected"]) : [],
          } satisfies CadreSentPayload;
        }
        // Present and non-empty means this turn was addressed to a colleague and withheld from the
        // agent. Carried even when empty-after-filtering is impossible, because the *absence* of the
        // key is what every older event has and must keep meaning "an ordinary turn".
        if (Array.isArray(d.mentions) && d.mentions.length > 0) {
          custom["mentions"] = d.mentions as CadreMentions;
        }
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
        // And every status that says nothing but its own name - the thinking heartbeat among them,
        // which is why this is one rule and not a growing list of subtypes to hide. See
        // {@link saysOnlyItsName} for why the test is on what the frame carries rather than on what
        // it is called.
        if (saysOnlyItsName(d)) break;
        const data: CadreStatusData = { phase: str(d.phase, "status") };
        if (d.detail !== undefined) data.detail = d.detail;
        // Carried, not folded into `detail`: a renderer has to be able to *style* the difference
        // between "here is what happened" and "this view is degraded, and here is why".
        if (typeof d.structured === "boolean") data.structured = d.structured;
        if (typeof d.reason === "string" && d.reason.length > 0) data.reason = d.reason;
        out.push(dataMessage(id(), DATA_PART.status, data));
        break;
      }

      case "transcript_line": {
        // `text` is the rendered line; `parsed` rides along when the tail adapter managed to parse
        // the line but produced no first-class event, so nothing on the wire is discarded here.
        const data: CadreTranscriptLineData = { text: str(d.text ?? d.raw) };
        if (d.parsed !== undefined) data.parsed = d.parsed;
        out.push(dataMessage(id(), DATA_PART.transcriptLine, data));
        break;
      }

      case "error": {
        // Not `status: {type:"incomplete", reason:"error"}`, though the library models that:
        // message status is read only from the *first* output of an assistant run, so an error
        // mid-run would be discarded entirely and render nothing. An inline part cannot be lost.
        const data: CadreErrorData = { message: str(d.message, "error") };
        out.push(dataMessage(id(), DATA_PART.error, data));
        break;
      }

      case "permission_request": {
        // Inert and informational. Approvals do not route through the runtime at all (§8.2): the
        // pinned `PermissionPrompt` bar owns them, so no `approval`/`interrupt` part is emitted -
        // that would create a second, inline approval channel we explicitly do not want.
        const data: CadrePermissionRequestData = { requestId: str(d.requestId), tool: str(d.tool, "tool") };
        if (d.input !== undefined) data.input = d.input;
        out.push(dataMessage(id(), DATA_PART.permissionRequest, data));
        break;
      }

      case "approval_resolved": {
        const data: CadreApprovalResolvedData = {
          requestId: str(d.requestId),
          userId: str(d.userId),
          name: str(d.name),
          decision: str(d.decision),
        };
        if (d.scope !== undefined) data.scope = str(d.scope);
        out.push(dataMessage(id(), DATA_PART.approvalResolved, data));
        break;
      }

      case "permission_withdrawn": {
        // A line in the scrollback as well as the disappearance of the buttons. Somebody reading
        // back has to be able to see that the question was retired and on what grounds - the
        // absence of a prompt says nothing at all, and "nobody answered, so it was refused" is
        // exactly the thing a reader would otherwise have to guess at.
        const data: CadrePermissionWithdrawnData = {
          requestId: str(d.requestId),
          cause: str(d.cause, "withdrawn"),
          reason: str(d.reason, "it can no longer be answered"),
        };
        out.push(dataMessage(id(), DATA_PART.permissionWithdrawn, data));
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
        // which `StatusPart` drew as `[status] switched to opus` over an open block of JSON - wire
        // shape shown back to the person who had picked that model from the composer a second
        // earlier. See `CadreBindingChangedData` for what is kept and what is not.
        const to = typeof d.to === "object" && d.to !== null ? (d.to as Record<string, unknown>) : {};
        const model = str(to.model);
        const changed: CadreBindingChangedData = {
          target: model || str(to.mode),
          isModel: model !== "",
          restarted: d.restarted === true,
        };
        // Only when non-empty: `lost: []` is the ordinary case, and rendering it invites the
        // reader to wonder what was lost.
        if (Array.isArray(d.lost) && d.lost.length > 0) {
          const lost = d.lost.map((entry) => str(entry)).filter((entry) => entry !== "");
          if (lost.length > 0) changed.lost = lost;
        }
        // The *name*, never the id — see `CadreBindingChangedData.by`. The daemon resolves one
        // before writing the event, so a `by` arriving without a name is a malformed emitter, and
        // this drops the actor rather than putting `u-1` into a sentence. Unattributed is honest;
        // an id in prose only looks like information.
        const by = typeof d.by === "object" && d.by !== null ? (d.by as Record<string, unknown>) : {};
        const byName = str(by.name);
        if (byName !== "") changed.by = byName;
        out.push(dataMessage(id(), DATA_PART.bindingChanged, changed));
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
          const data: CadreUnknownData = { kind, data: event.event.data };
          out.push(dataMessage(id(), DATA_PART.unknown, data));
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
        const detail: Record<string, unknown> = { used: d.used, size: d.size };
        if (d.cost !== undefined) detail.cost = d.cost;
        const phase = `context ${str(d.used, "?")}/${str(d.size, "?")} tokens`;
        if (openUsage) {
          openUsage.phase = phase;
          openUsage.detail = detail;
          break;
        }
        openUsage = { phase, detail };
        out.push(dataMessage(id(), DATA_PART.status, openUsage));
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
        // `Lifecycle` per session, on `cadre_daemon::session::Session`, published into the numbered
        // stream), and **no surface consumes them yet**. So this case is not a placeholder for an
        // event that does not exist; it is the deliberate decision that the scrollback is not that
        // surface, and it keeps the `never` below a build fence so a first-class event cannot
        // degrade to `unknown`. See `crates/cadre-protocol/src/lifecycle.rs`.
        break;
      }

      case "agent_thought_chunk": {
        // Unreachable: the thinking fold above returns on every chunk, folded or not. Named anyway,
        // so the `never` fence below keeps covering every kind and a chunk that somehow reached the
        // switch degrades to nothing rather than to an `unknown` part.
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

      default: {
        // Exhaustive today; the annotation is what fails the build if `EventKind` grows. The
        // branch still runs, so an unknown kind off the wire degrades to an inert part instead of
        // vanishing (which is what `TranscriptView` does today, printing the bare kind).
        const exhaustive: never = kind;
        const data: CadreUnknownData = { kind: String(exhaustive), data: event.event.data };
        out.push(dataMessage(id(), DATA_PART.unknown, data));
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
export function createMessageMemo(): (events: readonly SessionEventMsg[], sessionId: string) => ConverterMessage[] {
  let lastEvents: readonly SessionEventMsg[] | undefined;
  let lastSessionId: string | undefined;
  let lastResult: ConverterMessage[] = [];

  return (events, sessionId) => {
    if (lastEvents === events && lastSessionId === sessionId) return lastResult;
    const next = eventsToMessages(events, sessionId);
    // A different session is a different id namespace; nothing from the previous one can match,
    // and reusing across it would be wrong rather than merely wasteful.
    if (lastSessionId === sessionId) {
      const shared = Math.min(next.length, lastResult.length);
      for (let i = 0; i < shared; i += 1) {
        const previous = lastResult[i]!;
        if (equivalent(previous, next[i])) next[i] = previous;
      }
    }
    lastEvents = events;
    lastSessionId = sessionId;
    lastResult = next;
    return next;
  };
}
