import type { SessionEventMsg } from "@cadre/protocol";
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
 * - **Every `data-*` part needs a renderer.** `status`, `transcript_line`, `error`,
 *   `permission_request` and `approval_resolved` carry no visible text of their own, and neither
 *   does `user_message` attribution: the phase that mounts this must register a component per
 *   `DATA_PART` entry and read `metadata.custom.author`, or those lines render as nothing.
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
 */
export const DATA_PART = {
  status: "data-cadre-status",
  transcriptLine: "data-cadre-transcript-line",
  error: "data-cadre-error",
  permissionRequest: "data-cadre-permission-request",
  approvalResolved: "data-cadre-approval-resolved",
  permissionWithdrawn: "data-cadre-permission-withdrawn",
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
export type CadreUnknownData = { kind: string; data: unknown };

/** Author of a `user_message`; multi-human attribution has no first-class concept (§8.1). */
export type CadreAuthor = { userId: string; name: string };

/**
 * What the model actually received, when that differs from what the person typed.
 *
 * The bubble shows the human's words; this is what sits behind the disclosure beside it. Both
 * halves matter: attributing an injected payload to a person is wrong, and hiding what an agent
 * was given makes it undebuggable.
 */
export type CadreSentPayload = { fullText: string; injected: { kind: string; chars: number }[] };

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
};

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
export function eventsToMessages(events: readonly SessionEventMsg[], sessionId: string): ConverterMessage[] {
  const out: ConverterMessage[] = [];
  const usedIds = new Set<string>();
  const usedToolCallIds = new Set<string>();

  // Pass 1 - index every tool call before emitting anything, so a result that arrives *before*
  // its call (out-of-order seq) still pairs instead of being reported as an orphan.
  const recordByIndex = new Map<number, CallRecord>();
  const callsByWireId = new Map<string, CallRecord[]>();
  events.forEach((event, index) => {
    if (event.event.kind !== "tool_call") return;
    const wireId = rawToolCallId(dataOf(event));
    const record: CallRecord = {
      toolCallId: uniqueToolCallId(wireId ?? `cadre-tool:${sessionId}:${event.seq}`, event.seq, usedToolCallIds),
      runId: -1,
      consumed: false,
    };
    recordByIndex.set(index, record);
    // A call with no id at all is unpairable - registering it under "" would let it swallow an
    // unrelated id-less result. It still renders; it just never receives one.
    if (wireId === undefined) return;
    const list = callsByWireId.get(wireId);
    if (list) list.push(record);
    else callsByWireId.set(wireId, [record]);
  });

  // A user message ends the assistant run the library folds tool results into
  // (`chunkExternalMessages` flushes on a user/system role), so a `{role:"tool"}` message emitted
  // across that boundary would find no call and be dropped. `runId` tracks which run a call is in.
  let runId = 0;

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

  events.forEach((event, index) => {
    const { kind } = event.event;
    const d = dataOf(event);
    const id = (): string => makeId(sessionId, event.seq, usedIds);

    switch (kind) {
      case "assistant_text": {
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
        out.push(assistantMessage(id(), [part]));
        break;
      }

      case "tool_result": {
        // `output`, never `content`: every adapter (claude, codex-app-server, codex-sdk,
        // codex-tail) normalizes to `output`, and reading `content` shipped for months rendering
        // every tool result empty (fixed in cbc67fd). Only a *missing* output is substituted, and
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
        const author: CadreAuthor = { userId: str(d.userId), name: str(d.name) };
        const custom: Record<string, unknown> = { author };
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
        out.push({
          role: "user",
          id: id(),
          content: [{ type: "text", text: str(d.text) }],
          metadata: { custom },
        });
        runId += 1;
        break;
      }

      case "status": {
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
        // Deliberately a status line rather than the inert `unknown` part the default would give
        // it. A T1 rebind **restarts the agent process**, which the design says "cannot be a
        // silent toggle" (§7.1), and a T0 model switch changes who answered every turn after it -
        // both are things a reader scrolling back needs to see at the point they happened.
        //
        // The summary names the destination because that is the question ("what is it running
        // now?"); the full from/to pair, the tier, and anything the transition dropped ride along
        // in the disclosure, which `StatusPart` opens only when it is short.
        const to = typeof d.to === "object" && d.to !== null ? (d.to as Record<string, unknown>) : {};
        const target = str(to.model) || str(to.mode) || "a new binding";
        const detail: Record<string, unknown> = { tier: d.tier, from: d.from, to: d.to };
        // Only when non-empty: `lost: []` is the ordinary case, and rendering it invites the
        // reader to wonder what was lost.
        if (Array.isArray(d.lost) && d.lost.length > 0) detail.lost = d.lost;
        out.push(
          dataMessage(id(), DATA_PART.status, {
            phase: d.restarted === true ? `restarted on ${target}` : `switched to ${target}`,
            detail,
          } satisfies CadreStatusData),
        );
        break;
      }

      case "agent_thought_chunk": {
        // A status line rather than assistant text. The text *is* the model's own reasoning, and
        // pushing it through `assistantMessage` would render it as the answer — a reader scrolling
        // back could not tell what the agent concluded from what it merely considered, which is a
        // worse failure than showing it plainly. `phase` names the activity, the reasoning rides in
        // `detail`, and a part that styles thinking properly is still to be designed.
        out.push(
          dataMessage(id(), DATA_PART.status, {
            phase: "thinking",
            detail: { text: str(d.text) },
          } satisfies CadreStatusData),
        );
        break;
      }

      case "plan": {
        // The count is the summary because it is the question a reader has scrolling past ("how
        // much is left?"); the entries ride in the disclosure. A first-class checklist that updates
        // in place is the right rendering and is not this change.
        const entries = Array.isArray(d.entries) ? d.entries : [];
        out.push(
          dataMessage(id(), DATA_PART.status, {
            phase: entries.length === 1 ? "plan: 1 step" : `plan: ${entries.length} steps`,
            detail: { entries },
          } satisfies CadreStatusData),
        );
        break;
      }

      case "usage_update": {
        // Occupancy, not a token breakdown: ACP v1 carries `used`/`size` and an optional cost and
        // nothing finer, so this says what is known rather than implying an accounting it does not
        // have. Cost only when the vendor sent one - a missing price is not zero.
        const detail: Record<string, unknown> = { used: d.used, size: d.size };
        if (d.cost !== undefined) detail.cost = d.cost;
        out.push(
          dataMessage(id(), DATA_PART.status, {
            phase: `context ${str(d.used, "?")}/${str(d.size, "?")} tokens`,
            detail,
          } satisfies CadreStatusData),
        );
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
