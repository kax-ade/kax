/**
 * A **round**: a human turn, plus everything the agent did answering it.
 *
 * # Why this module exists at all
 *
 * The reader wants two different things from a round depending on whether it is still going. From a
 * *running* round they want the work — which tool is in flight, what it printed. From a *finished*
 * one they want the answer, and every tool call in between is scrollback to get past. The transcript
 * had no concept that could tell those two apart, so it showed the work for ever.
 *
 * # Why a round is mostly a *parts* problem
 *
 * `joinExternalMessages` merges a contiguous run of agent output into **one** assistant message
 * (`Transcript.tsx` says so above `AssistantMessage`). So the usual round is two messages —
 * `[user][assistant]` — and "the agent's intermediate output" is a span of *parts* inside the second
 * one. {@link splitRounds} therefore does the cheap half (where do rounds begin and end, and what is
 * true of each), and {@link planAgentRun} does the half that matters: which parts are work and which
 * one is the answer.
 *
 * It is written for **more** than one agent message per round anyway, because nothing in the library
 * promises the merge: a `data-*` message can land between two runs, and a transcript is re-chunked
 * after conversion. {@link tailOwnerIndex} is what keeps that case correct without the renderer guessing.
 *
 * # Pure on purpose
 *
 * No React, no clock, no `t`. The rules here are the ones most likely to be got subtly wrong — a
 * lone tool call grouped as a run, an error folded away with the work, a tail claimed by two
 * messages — and every one of them is a table-driven test rather than something to notice in a
 * screenshot.
 */

import { DATA_PART, type CadreRoundSpan } from "./convert.js";

/**
 * What this module needs of a thread message, and nothing more.
 *
 * Structural, like the selectors in `parts.tsx`: the runtime's `ThreadMessage` carries a great deal
 * this does not read, and declaring the whole of it would tie these rules to a library type that
 * changes for reasons that have nothing to do with rounds.
 */
export interface RoundMessageLike {
  readonly id?: string;
  readonly role?: string;
  readonly content?: readonly unknown[];
  readonly metadata?: { readonly custom?: Record<string, unknown> };
}

/** One round, and everything about it a renderer or the nav rail has to ask. */
export interface Round {
  /**
   * Stable identity, and the key the reader's expand/collapse choice is remembered under.
   *
   * The prompt's id where there is one, because that is the message the round *is*. A headless
   * round falls back to its first message's id, which is stable for the same reason: assistant-ui
   * keys on ids the archive's backwards numbering and the live store's insert-only ordering both
   * hold still (see `scroll-anchor.ts`).
   */
  readonly key: string;
  /** The opening human turn, or `undefined` for agent output that precedes any. */
  readonly promptId: string | undefined;
  /** The prompt's first line, collapsed and capped — the rail's tooltip and accessible name. */
  readonly prompt: string;
  /** Every message in the round, in order, the prompt included. */
  readonly messageIds: readonly string[];
  /** The agent messages, in order. Empty for a prompt nothing has answered yet. */
  readonly agentMessageIds: readonly string[];
  /**
   * The message holding the round's answer, or `undefined` when the round ended on work.
   *
   * Computed here rather than in the renderer because {@link tailOwnerIndex}'s scan is over the whole
   * round, and a message cannot see its siblings.
   */
  readonly tailMessageId: string | undefined;
  /** How many tool calls the round made, for the summary row. */
  readonly toolCalls: number;
  /** An errored tool call, or an `error` part, anywhere in the round. */
  readonly failed: boolean;
  /** The prompt's stamp; `undefined` when the transcript carries none. */
  readonly startedAt: string | undefined;
  /** The last stamp in the round. Equal to `startedAt` for a round nothing has answered. */
  readonly endedAt: string | undefined;
  /** Whether anything would be folded away. False for a round that is only an answer. */
  readonly hasIntermediate: boolean;
  /**
   * Whether folding this round away is meaningful.
   *
   * False for a **headless** round — agent output before any human turn, which is how a mirrored
   * transcript opens mid-reply. There is no prompt, so there is nothing this is a round *of*, and a
   * summary row over it would fold the top of the conversation behind a description of nothing.
   */
  readonly collapsible: boolean;
}

/**
 * Where the round's answer lives, when it has one.
 *
 * **The answer has to be what the round ended on.** A round that said "let me check the tests" and
 * then spent four minutes in `cargo` did not answer anything: it stopped mid-work, because it was
 * interrupted or is being read while the last call is still in flight. Showing that sentence as the
 * answer would dress an unfinished round as a finished one, so a round whose last act was work has
 * no tail and shows its summary alone.
 *
 * Scanned across the whole round rather than per message, which is the scope the question has: the
 * last text may sit in an earlier message than the last tool call. Messages carrying nothing but
 * always-visible asides do not decide it either way — see {@link tailIndexOf}.
 *
 * # Why this returns a **position** and not an id
 *
 * It returned `message.id` first, and that conflated two different answers into one `undefined`:
 * "this round ended on work, so there is no tail" and "the tail's message has no id". `id` is
 * optional on {@link RoundMessageLike}, so the second is reachable for the declared input — and the
 * consequence was the bad kind: `roundOf` would pass `ownsTail: false`, the round's closing paragraph
 * would be classified as work, and it would **vanish** when the round folded. An index cannot be
 * absent, so the ambiguity is gone rather than guarded against. Codex caught this.
 *
 * The renderer still compares by id ({@link Round.tailMessageId}), and that is sound where it runs:
 * assistant-ui assigns every message an id before a component ever sees it. What this change removes
 * is the case where *this module* has to reason about a missing one.
 */
export function tailOwnerIndex(agentMessages: readonly RoundMessageLike[]): number | undefined {
  for (let i = agentMessages.length - 1; i >= 0; i -= 1) {
    const message = agentMessages[i];
    if (message === undefined) continue;
    const decided = tailIndexOf(message.content ?? []);
    if (decided === undefined) continue;
    return decided >= 0 ? i : undefined;
  }
  return undefined;
}

/**
 * One thing to draw, and when it is drawn.
 *
 * `visibility` rather than a boolean, because there are three answers and not two: a part can be
 * the round's answer (`tail`, shown even when the round is folded), its work (`intermediate`, folded
 * with the round), or an outcome that is never folded (`always` — see {@link ALWAYS_VISIBLE}).
 *
 * A `tool-run` has no `visibility` field: a run of tool calls is work by definition, and giving it
 * one would invite a caller to ask whether a group could be the answer.
 */
export type RunSlot =
  | { readonly kind: "part"; readonly index: number; readonly visibility: "always" | "intermediate" | "tail" }
  | {
      readonly kind: "tool-run";
      /**
       * Indices into the message's parts, in order. **One or more.**
       *
       * A run of one is still a run, so that a call does not change DOM parent — and therefore does
       * not lose its open/closed state — when the next one streams in beside it. Whether to draw a
       * header for it is the renderer's decision; see the note in {@link planAgentRun}.
       */
      readonly indices: readonly number[];
      /** Every distinct tool name, in first-use order. Capping is the renderer's business. */
      readonly tools: readonly string[];
    };

/**
 * The parts that survive a folded round, because they are **outcomes rather than work**.
 *
 * This is a deliberate exception to "a finished round shows only its answer", and the exception is
 * the point: a summary reading `ran for 4m 12s` over a hidden failure makes the transcript claim
 * less than it knows, and a permission request is by definition the one thing waiting on the reader.
 * Its resolution is here too — a request kept without its outcome would read as still outstanding
 * for the rest of the session.
 *
 * A time divider is here for a different reason: it reports no work at all. It orients the reader in
 * time, and a reader scrolling a folded transcript needs that more, not less.
 */
/** The `data-` prefix the converter emits, which the library moves into a `name` field. */
const DATA_PREFIX = "data-";

/**
 * Declared **above** {@link ALWAYS_VISIBLE} rather than beside its siblings, and it has to be: that
 * set's initializer calls this at module scope, so a declaration after it is a temporal dead zone
 * and the module throws on import.
 */
function strippedName(type: string): string {
  return type.startsWith(DATA_PREFIX) ? type.slice(DATA_PREFIX.length) : type;
}

const ALWAYS_VISIBLE: ReadonlySet<string> = new Set<string>(
  [
    DATA_PART.error,
    DATA_PART.permissionRequest,
    DATA_PART.approvalResolved,
    DATA_PART.permissionWithdrawn,
    DATA_PART.timeDivider,
  ].map(strippedName),
);

/**
 * Which `data-*` part this is, by the name the *library* uses — or `undefined` for a part that is not
 * one.
 *
 * **Two shapes, and mixing them up was a real defect rather than a hypothetical.** The converter emits
 * `{ type: "data-cadre-error", data }`; `fromThreadMessageLike` rewrites that to
 * `{ type: "data", name: "cadre-error", data }`, which is what a renderer actually receives. A check
 * written against the converter's spelling therefore matched in a unit test fed converter output and
 * matched **nothing at runtime** — an `error` part folded away with the work it was supposed to
 * outlive, silently.
 *
 * Both are accepted rather than only the normalized one, because `splitRounds` is called on both:
 * `Transcript.tsx` passes the runtime's messages, and the tests below pass the converter's. Refusing
 * one would just move the trap.
 */
export function dataPartName(part: unknown): string | undefined {
  const type = partTypeOf(part);
  if (type === undefined) return undefined;
  if (type === "data") {
    const name = (part as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return type.startsWith(DATA_PREFIX) ? type.slice(DATA_PREFIX.length) : undefined;
}

/**
 * Turn one agent message's parts into slots: group the tool runs, name the tail, mark the rest.
 *
 * `ownsTail` comes from {@link tailOwnerIndex} and is not something this can decide for itself — the
 * round's last text may live in a *later* message, and a message that claimed a tail it does not own
 * would show its own last paragraph as the answer to the prompt.
 *
 * **A lone tool call is not a run.** Wrapping one line in a disclosure adds a click and hides
 * nothing, so grouping starts at two.
 *
 * **Slots stay in document order**, which is why an always-visible part *breaks* a run rather than
 * being hoisted out of it. Hoisting would keep one group at the cost of moving a failure away from
 * the call it followed; two groups is the truthful shape.
 */
export function planAgentRun(parts: readonly unknown[], ownsTail: boolean): readonly RunSlot[] {
  // Where the answer starts, not which part it is: it can be several paragraphs. `-1` means the
  // round ended on work and has no answer, which no index can equal.
  const tailStart = ownsTail ? (tailIndexOf(parts) ?? -1) : -1;
  const slots: RunSlot[] = [];
  let index = 0;
  while (index < parts.length) {
    // A tool call is never the tail, so a run can be gathered without consulting `tailIndex`.
    if (isToolCall(parts[index])) {
      const start = index;
      const tools: string[] = [];
      while (index < parts.length && isToolCall(parts[index])) {
        const name = toolNameOf(parts[index]);
        if (name !== undefined && !tools.includes(name)) tools.push(name);
        index += 1;
      }
      /*
        **Every run is a run, including a run of one**, and that is a change from the first version.

        It emitted a lone call as a plain part, on the reasonable ground that a disclosure wrapped
        round one line adds a click and hides nothing. The consequence was worse than the click: as a
        second call streams in, the first stops being a lone part and becomes a member of a group — so
        its component changes **DOM parent**, React unmounts and remounts it, and a call the reader had
        opened snaps shut mid-stream. No `key` can fix that; the element really does move.

        So the *structure* is stable from the first call and the **header** is what is conditional:
        `ToolRun` draws no header and no disclosure for a single call, which keeps the original
        argument intact. Found by an independent review pass.
      */
      slots.push({ kind: "tool-run", indices: range(start, index), tools });
      continue;
    }
    slots.push({
      kind: "part",
      index,
      visibility: alwaysVisible(parts[index])
        ? "always"
        // Every text part from the run's start onwards. The `isText` guard is belt and braces: by
        // `tailIndexOf`'s construction nothing in that range is anything else.
        : tailStart >= 0 && index >= tailStart && isText(parts[index])
          ? "tail"
          : "intermediate",
    });
    index += 1;
  }
  return slots;
}

/**
 * Split a thread into rounds.
 *
 * A round opens at a `role: "user"` message and runs to just before the next one. Two consecutive
 * user messages — two people typing — therefore get a round each, which follows directly from "ends
 * before the next user message" rather than being a special case.
 *
 * Tool results do not confuse this. The converter folds a `tool_result` onto its `tool_call` part
 * (see `parts.tsx` above `TranscriptToolCall`), so by the time a thread is rendered a `role: "user"`
 * message is a turn somebody typed.
 */
export function splitRounds(messages: readonly RoundMessageLike[]): readonly Round[] {
  const rounds: Round[] = [];
  let open: RoundMessageLike[] = [];

  const close = () => {
    if (open.length === 0) return;
    rounds.push(roundOf(open));
    open = [];
  };

  for (const message of messages) {
    if (message.role === "user") close();
    open.push(message);
  }
  close();
  return rounds;
}

function roundOf(messages: readonly RoundMessageLike[]): Round {
  const first = messages[0];
  const prompt = first?.role === "user" ? first : undefined;
  const agents = messages.filter((message) => message.role !== "user");
  const promptId = prompt?.id;

  let toolCalls = 0;
  let failed = false;
  let hasIntermediate = false;
  // By position, so an agent message with no `id` still owns the tail it has — see
  // `tailOwnerIndex`. The id below is for the renderer, which has one for every message.
  const tailIndex = tailOwnerIndex(agents);
  for (const [index, message] of agents.entries()) {
    for (const slot of planAgentRun(message.content ?? [], index === tailIndex)) {
      if (slot.kind === "tool-run") {
        toolCalls += slot.indices.length;
        hasIntermediate = true;
        for (const index of slot.indices) {
          if (isErroredToolCall((message.content ?? [])[index])) failed = true;
        }
        continue;
      }
      const part = (message.content ?? [])[slot.index];
      if (isToolCall(part)) {
        toolCalls += 1;
        if (isErroredToolCall(part)) failed = true;
      }
      // By the library's name, not the converter's: see {@link dataPartName}.
      if (dataPartName(part) === strippedName(DATA_PART.error)) failed = true;
      if (slot.visibility === "intermediate") hasIntermediate = true;
    }
  }

  // Both ends come off the prompt, which is the only message in a round whose metadata survives the
  // library's fold. See `CadreRoundSpan` in `convert.ts` - the span also covers events that render
  // no row at all, which is why it cannot be recovered from the messages here.
  const span = spanOf(prompt);
  return {
    key: promptId ?? first?.id ?? "",
    promptId,
    prompt: firstLine(promptTextOf(prompt)),
    messageIds: messages.map((message) => message.id ?? ""),
    agentMessageIds: agents.map((message) => message.id ?? ""),
    tailMessageId: tailIndex === undefined ? undefined : agents[tailIndex]?.id,
    toolCalls,
    failed,
    startedAt: span?.startedAt,
    endedAt: span?.endedAt,
    hasIntermediate,
    collapsible: promptId !== undefined,
  };
}

/* ── the small structural readers ──────────────────────────────────────────────────────────── */

type PartLike = { type?: unknown; text?: unknown; toolName?: unknown; isError?: unknown };

function partTypeOf(part: unknown): string | undefined {
  const type = (part as PartLike | undefined)?.type;
  return typeof type === "string" ? type : undefined;
}

function isToolCall(part: unknown): boolean {
  return partTypeOf(part) === "tool-call";
}

/**
 * A call that came back as a failure — **not** one that has no result yet.
 *
 * `isError === true` rather than truthiness, because `undefined` is the ordinary state of every call
 * in flight and a running round would otherwise light up the nav rail red for doing its job.
 */
function isErroredToolCall(part: unknown): boolean {
  return isToolCall(part) && (part as PartLike).isError === true;
}

function toolNameOf(part: unknown): string | undefined {
  const name = (part as PartLike | undefined)?.toolName;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

function alwaysVisible(part: unknown): boolean {
  const name = dataPartName(part);
  return name !== undefined && ALWAYS_VISIBLE.has(name);
}

function isText(part: unknown): boolean {
  return partTypeOf(part) === "text";
}

/**
 * Where the round's answer **starts**, as three distinct answers rather than two.
 *
 * - an **index** — the first part of the trailing run of speech; this message ends on speech;
 * - **`-1`** — this message ends on *work*, so the round has no answer to show;
 * - **`undefined`** — nothing here decides, because every part is an always-visible aside.
 *
 * The third case is what lets {@link tailOwnerIndex} keep looking. A `data-*` message landing after the
 * agent's last paragraph (a time divider, a permission notice) must not answer "the round ended on
 * something that is not text" and erase an answer that is right there above it.
 *
 * # Why it is a **run** and not the last part
 *
 * This returned a single index first, and that was wrong in a way only a realistic fixture showed.
 * Claude emits one `assistant_text` per block, so a three-paragraph answer arrives as three events —
 * the `markdown-transcript` scenario is exactly that shape — and they merge into one message as three
 * consecutive text parts. Keeping only the last one showed the closing sentence and folded the
 * headings, the code block, the table and the quote away with the *tool calls*, which is not what
 * "only display the last agent message" asks for: from a reader's side the agent's reply **is** one
 * message, and the split into parts is an artefact of streaming.
 *
 * So the answer is every text part at the end, uninterrupted by work. A tool call between two
 * paragraphs still cuts the run — everything before that call is work, and the paragraph that
 * introduced it belongs with the work it introduced.
 */
function tailIndexOf(parts: readonly unknown[]): number | undefined {
  let end: number | undefined;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    if (alwaysVisible(parts[i])) continue;
    if (!isText(parts[i])) return end === undefined ? -1 : end;
    end = i;
    // Keep walking: the run may be several paragraphs long.
  }
  return end;
}

/**
 * The round span the converter hung on the prompt, or `undefined`.
 *
 * Both ends are validated rather than cast. A transcript can reach here from an **archive** written
 * by an older client, and one non-string end must not put `NaN` through `elapsedMs` — which would
 * clamp to `0s` and so *claim* the round was instant, where saying nothing is the truth.
 */
function spanOf(prompt: RoundMessageLike | undefined): CadreRoundSpan | undefined {
  const span = prompt?.metadata?.custom?.["round"];
  if (typeof span !== "object" || span === null) return undefined;
  const { startedAt, endedAt } = span as Partial<CadreRoundSpan>;
  if (typeof startedAt !== "string" || typeof endedAt !== "string") return undefined;
  return { startedAt, endedAt };
}

function promptTextOf(prompt: RoundMessageLike | undefined): string {
  for (const part of prompt?.content ?? []) {
    if (!isText(part)) continue;
    const text = (part as PartLike).text;
    if (typeof text === "string") return text;
  }
  return "";
}

/** How much of a prompt fits on a tooltip. Long enough to recognise a turn, short enough to read. */
const PROMPT_LINE_LIMIT = 120;

/**
 * The prompt's first line, for a rail dot's name.
 *
 * Sliced in **code points**, so a prompt that opens with an emoji is not cut through a surrogate
 * pair — the same hazard `previewOf` in `parts.tsx` documents, and the same reason: half a pair
 * renders as a replacement glyph, which is the one way a preview shows something nobody typed.
 */
function firstLine(text: string): string {
  const line = (text.split("\n").find((candidate) => candidate.trim().length > 0) ?? "").trim();
  const points = [...line];
  return points.length <= PROMPT_LINE_LIMIT ? line : `${points.slice(0, PROMPT_LINE_LIMIT).join("")}…`;
}

function range(from: number, to: number): number[] {
  const out: number[] = [];
  for (let i = from; i < to; i += 1) out.push(i);
  return out;
}
