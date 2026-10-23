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

import { DATA_PART, type CadreRoundOutcome, type CadreRoundSpan } from "./convert.js";
import { imagesOfParts, type TurnImage } from "./turnImages.js";
import { SPAWN_TOOLS } from "./board.js";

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
  /**
   * The message holding the round's **last act**, when that act was work rather than speech.
   *
   * `undefined` whenever {@link tailMessageId} is set: a round that ended on speech already keeps its
   * closing paragraph on screen, and naming a second closing thing would pull two items out of one
   * folded round.
   *
   * # Why a folded round has to show something
   *
   * A round that stopped mid-work — interrupted, cancelled, the process gone — used to fold to its
   * header and nothing else, because it has no answer and every tool call is "intermediate". So the
   * one round a reader most needs to look at, the one that did *not* finish, was the one that showed
   * least: a grey line saying how long it ran, with no sign of what it was doing when it stopped.
   *
   * The last thing it did is the closest thing it has to an answer, so it stays on screen with the
   * round folded, and the renderer opens it. The rest of the work still folds away, which is what
   * keeps this from being "give up on folding".
   */
  readonly closingMessageId: string | undefined;
  /** How many tool calls the round made, for the summary row. */
  readonly toolCalls: number;
  /**
   * The ids of those calls, in order - what joins a round to the edits `diff/fileEdits.ts` reads
   * off the session's events, for the turn card and the Review tab.
   */
  readonly toolCallIds: readonly string[];
  /**
   * The prompt's position in the conversation's events (`CadreRoundSpan.promptIndex`), or
   * `undefined` for a round with no prompt. The turn card's join to the session's edits: unlike the
   * tool call ids it survives the transcript window, which can cut a long round's early calls off.
   */
  readonly promptEventIndex: number | undefined;
  /**
   * An errored tool call, or an `error` part, anywhere in the round.
   *
   * **A statement about a step, not about the round** — which is why {@link outcome} exists beside
   * it and why the header no longer says "something failed". A round that greps a missing path,
   * notices, and finishes the job has `failed: true` and ended perfectly well.
   */
  readonly failed: boolean;
  /**
   * How the round ended, in the daemon's own words, or `undefined` when nothing said.
   *
   * Read off the prompt's {@link CadreRoundSpan} rather than derived here, for the reason the span
   * itself records: the lifecycle edge that carries it renders no row, so this module cannot see it.
   * Absent for a round still running and for any transcript with no lifecycle edges in it.
   */
  readonly outcome: CadreRoundOutcome | undefined;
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
  /**
   * The images the round's work produced — files it wrote, generations, image blocks in results —
   * for the per-turn summary's strip. See `turnImages.ts` for what counts.
   */
  readonly images: readonly TurnImage[];
  /**
   * The subset of {@link toolCallIds} that started a subagent (`Agent`, `Task`, `spawn_agent`). Empty
   * for almost every round, which is what lets the per-turn subagent list skip the round entirely.
   */
  readonly subagentCallIds: readonly string[];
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
      /**
       * Every part the run draws, in document order: its calls **and the thinking between them**.
       *
       * Codex reasons between commands — reasoning, a command, reasoning, a command — and with the
       * thinking outside the run, every command was a run of one and "Ran commands" never formed.
       * So a thinking part that leads into a call is folded in, and the run's header can show the
       * latest of it in place of the count (#1029). `indices` stays the calls alone, which is what
       * every count of tool uses wants.
       */
      readonly members: readonly number[];
      /** The thinking parts among {@link members}, in order. The last is the header's. */
      readonly thoughts: readonly number[];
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

/**
 * The one part type that survives a fold **whatever it says**: a time divider reports no work at
 * all, and a reader scrolling a folded transcript needs to be oriented in time more, not less.
 */
const ALWAYS_VISIBLE: ReadonlySet<string> = new Set<string>([DATA_PART.timeDivider].map(strippedName));

/** The unified machinery row, by the name the library gives it. See {@link dataPartName}. */
const LOG_PART = strippedName(DATA_PART.log);

/**
 * The levels a machinery row has to survive a fold at.
 *
 * This used to be four part types on {@link ALWAYS_VISIBLE} — `error` and the three permission rows
 * — and it is a level test now because they became one part type. The membership is deliberately
 * *not* identical to what it replaced: `warn` is new here, and it is the change the ladder was for.
 * A summary reading `ran for 4m 12s` over a hidden warning that the terminal died, or that the chat
 * has no transcript to show, makes the transcript claim less than it knows — which is the exact
 * argument the original set was chosen on.
 *
 * `info` is *not* included, so a rebind still folds away with the work around it. Markdown session
 * and compaction summaries stay visible, as do the permission rows below. A
 * permission request and its resolution are the exception among `info` rows and are handled by kind
 * below: a request is by definition the one thing waiting on the reader, and a request kept without
 * its outcome would read as still outstanding for the rest of the session.
 */
const FOLD_SURVIVING_LEVELS: ReadonlySet<string> = new Set(["error", "warn"]);

/** The `info` rows that outlive a fold regardless of level. See {@link FOLD_SURVIVING_LEVELS}. */
const FOLD_SURVIVING_KINDS: ReadonlySet<string> = new Set([
  "permission_request",
  "approval_resolved",
  "permission_withdrawn",
]);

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
    if (isToolCall(parts[index]) || (isThinking(parts[index]) && leadsIntoCall(parts, index))) {
      const tools: string[] = [];
      const calls: number[] = [];
      const members: number[] = [];
      const thoughts: number[] = [];
      while (index < parts.length && (isToolCall(parts[index]) || isThinking(parts[index]))) {
        // Thinking after the run's last call joins it only while nothing else follows — that is the
        // reasoning the agent is doing *now*, ahead of its next call, and it is what Codex shows in
        // the header while a turn runs. Once an answer arrives after it, it is about the answer, and
        // it is drawn on its own below the run.
        if (isThinking(parts[index]) && !leadsIntoCall(parts, index) && !trailsToEnd(parts, index)) break;
        if (isThinking(parts[index])) {
          thoughts.push(index);
        } else {
          const name = toolNameOf(parts[index]);
          if (name !== undefined && !tools.includes(name)) tools.push(name);
          calls.push(index);
        }
        members.push(index);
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
      slots.push({ kind: "tool-run", indices: calls, tools, members, thoughts });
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

/**
 * Every round in a conversation, as the little the **nav rail** needs of one.
 *
 * # Why the rail cannot use {@link splitRounds}
 *
 * It did, and that is the defect this fixes: the rail was handed the runtime's thread messages, which
 * are the *window* rather than the conversation (see `TranscriptRuntimeProvider`). So an index of the
 * whole transcript showed dots only for the hundred-odd messages currently mounted — a control whose
 * job is "show me where everything is" quietly showing where a slice of it is, with no indication
 * that it was doing so. The rail has to see all of it, so it reads the conversation directly.
 *
 * # Why it is a separate, cheaper pass
 *
 * `splitRounds` runs {@link planAgentRun} over every part of every agent message, which is exactly
 * the linear cost the window exists to keep off the hot path — running it over the full conversation
 * on every event would put it straight back. This reads one field off each **human** turn and skips
 * everything else except the first message of a reply loaded without its prompt, so it is a scan
 * of the array rather than of its contents.
 *
 * The price is that a stub knows nothing about the round's tool calls, `failed` included. That is the
 * caller's to fill in: `RoundNav` merges the richer {@link Round} for whichever rounds are mounted
 * and shows the rest by {@link RoundStub.outcome}, which comes off the prompt's own metadata and so
 * is available for every round whether or not it is on screen.
 */
export function indexRounds(
  messages: readonly RoundMessageLike[],
  /**
   * Stubs from the previous call, keyed on the message object, so an unchanged prompt is not
   * re-derived. Optional: a caller with nothing to reuse simply omits it.
   *
   * **This is not a micro-optimisation, and a review pass was right to press on it.** A live
   * transcript hands this a *new* array on every event — `createMessageMemo` keeps the message
   * objects but rebuilds the list — so a plain memo on array identity re-runs the whole scan per
   * token. The scan itself is cheap; {@link firstLine} is not, because it splits the prompt and then
   * spreads it into an array of **code points**, which is an allocation proportional to the prompt's
   * length. Per prompt, per event, over the whole conversation, on the hot path the window exists to
   * keep clear.
   *
   * Keyed on the message *object* rather than on its id, because identity is what the memo actually
   * preserves and an id can be absent. That is only sound because `createMessageMemo` reuses an
   * object exactly when the new one is **deeply equal** to it (see `equivalent`): a prompt whose
   * round span moved — a new `endedAt`, an outcome arriving — is therefore a different object and
   * misses the cache, which is what keeps a live round's verdict from being frozen at its first read.
   *
   * The `index` is re-checked rather than assumed: a `session.history` prepend shifts every position,
   * and a stub is only reusable if its own is still right.
   *
   * A **`WeakMap`**, and that is not interchangeable with a `Map` here. The running round's prompt is
   * superseded on every event of its own round, so a strong map would retain one dead entry per
   * event for the life of the pane — a leak proportional to the session, in the component that exists
   * to bound exactly that.
   */
  cache?: WeakMap<RoundMessageLike, RoundStub>,
): readonly RoundStub[] {
  const stubs: RoundStub[] = [];
  for (const [index, message] of messages.entries()) {
    // A replay can begin mid-reply, before the prompt is loaded. Its opening round uses the same
    // first-message key as splitRounds, so the dot can reveal and scroll to the visible work.
    if (message.role !== "user" && index !== 0) continue;
    const reused = cache?.get(message);
    if (reused !== undefined && reused.index === index) {
      stubs.push(reused);
      continue;
    }
    const span = spanOf(message);
    const stub: RoundStub = {
      key: message.id ?? "",
      index,
      prompt: message.role === "user" ? firstLine(promptTextOf(message)) : "",
      outcome: span?.outcome,
    };
    cache?.set(message, stub);
    stubs.push(stub);
  }
  return stubs;
}

/** One round, as much of it as an index of the whole conversation can afford to know. */
export interface RoundStub {
  /** The prompt's id, or opening reply's id — the same key {@link Round.key} carries. */
  readonly key: string;
  /**
   * Where the prompt sits in the **conversation**, so a rail click can mount a round that is above
   * the window. See `TranscriptWindow.reveal`.
   */
  readonly index: number;
  /** The prompt's first line, capped — the dot's accessible name and its tooltip. */
  readonly prompt: string;
  /** How the round ended, from the prompt's span. `undefined` while it runs, or when nothing said. */
  readonly outcome: CadreRoundOutcome | undefined;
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
  /**
   * The last agent message that draws anything, for a round with no answer. See
   * {@link Round.closingMessageId}.
   *
   * Tracked in this loop rather than found in a second one, because "draws anything" is exactly what
   * `planAgentRun` decides and re-deriving it would be a second opinion about the same question.
   */
  let closingIndex: number | undefined;
  for (const [index, message] of agents.entries()) {
    for (const slot of planAgentRun(message.content ?? [], index === tailIndex)) {
      closingIndex = index;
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
      // By the library's name, not the converter's: see {@link dataPartName}. And by the row's
      // *level* rather than by its part type, since the eight aside types became one: an `error`
      // event is the only thing that used to reach this line, and `level === "error"` is what that
      // event now looks like. A `warn` deliberately does not fail a round — the terminal dying is
      // worth a visible row, and it is not the round reporting that its own work broke.
      const logged = dataPartName(part) === LOG_PART ? logDataOf(part) : undefined;
      if (logged?.level === "error") failed = true;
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
    // Only when there is no answer: a round that ended on speech already shows its last act, and
    // naming a second one would fold two things out of the same round. See the field's doc.
    closingMessageId: tailIndex !== undefined || closingIndex === undefined
      ? undefined
      : agents[closingIndex]?.id,
    toolCalls,
    toolCallIds: agents.flatMap((message) => (message.content ?? []).flatMap(toolCallIdOf)),
    promptEventIndex: promptIndexOf(prompt),
    failed,
    outcome: span?.outcome,
    startedAt: span?.startedAt,
    endedAt: span?.endedAt,
    hasIntermediate,
    collapsible: promptId !== undefined,
    images: imagesOfParts(agents.flatMap((message) => message.content ?? [])),
    subagentCallIds: spawnCallIdsOf(agents),
  };
}

/** The ids of the round's delegation calls, in order. See {@link Round.subagentCallIds}. */
function spawnCallIdsOf(agents: readonly RoundMessageLike[]): string[] {
  const ids: string[] = [];
  for (const message of agents) {
    for (const part of message.content ?? []) {
      if (!isToolCall(part) || !SPAWN_TOOLS.has(toolNameOf(part) ?? "")) continue;
      const id = (part as { toolCallId?: unknown }).toolCallId;
      if (typeof id === "string" && id !== "") ids.push(id);
    }
  }
  return ids;
}

/* ── the small structural readers ──────────────────────────────────────────────────────────── */

type PartLike = { type?: unknown; text?: unknown; toolName?: unknown; isError?: unknown };

function partTypeOf(part: unknown): string | undefined {
  const type = (part as PartLike | undefined)?.type;
  return typeof type === "string" ? type : undefined;
}

function promptIndexOf(prompt: RoundMessageLike | undefined): number | undefined {
  const index = (prompt?.metadata?.custom?.["round"] as { promptIndex?: unknown } | undefined)?.promptIndex;
  return typeof index === "number" ? index : undefined;
}

function toolCallIdOf(part: unknown): string[] {
  const id = (part as { toolCallId?: unknown } | undefined)?.toolCallId;
  return isToolCall(part) && typeof id === "string" ? [id] : [];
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

/** The thinking part the converter emits (`CadreThinkingData`), in either of its two spellings. */
const THINKING_PART = strippedName(DATA_PART.thinking);

function isThinking(part: unknown): boolean {
  return dataPartName(part) === THINKING_PART;
}

/** A run of thinking starting at `index` is followed, through more thinking, by a tool call. */
function leadsIntoCall(parts: readonly unknown[], index: number): boolean {
  let at = index;
  while (at < parts.length && isThinking(parts[at])) at += 1;
  return at < parts.length && isToolCall(parts[at]);
}

/** A run of thinking starting at `index` runs to the end of the message with nothing after it. */
function trailsToEnd(parts: readonly unknown[], index: number): boolean {
  let at = index;
  while (at < parts.length && isThinking(parts[at])) at += 1;
  return at === parts.length;
}

function toolNameOf(part: unknown): string | undefined {
  const name = (part as PartLike | undefined)?.toolName;
  return typeof name === "string" && name.length > 0 ? name : undefined;
}

function alwaysVisible(part: unknown): boolean {
  const name = dataPartName(part);
  if (name === undefined) return false;
  if (ALWAYS_VISIBLE.has(name)) return true;
  if (name !== LOG_PART) return false;
  const data = logDataOf(part);
  return (
    data !== undefined
    && (FOLD_SURVIVING_LEVELS.has(data.level) || FOLD_SURVIVING_KINDS.has(data.kind)
      || data.summary)
  );
}

/**
 * The `CadreLogData` on a log part, read defensively.
 *
 * Read rather than cast because this walks parts from two sources — the runtime's messages and the
 * converter's own output, which `dataPartName` documents — and a fixture that hand-builds a part
 * without a `level` must not make a `.has()` throw and take the whole round index with it.
 */
function logDataOf(part: unknown): { level: string; kind: string; summary: boolean } | undefined {
  const data = (part as { data?: unknown } | undefined)?.data;
  if (typeof data !== "object" || data === null) return undefined;
  const record = data as Record<string, unknown>;
  return {
    level: typeof record.level === "string" ? record.level : "",
    kind: typeof record.kind === "string" ? record.kind : "",
    summary: Array.isArray(record.lines) && record.lines.some((line: unknown) => {
      const key = (line as { key?: unknown } | undefined)?.key;
      return key === "session.transcript.log.awaySummary" || key === "session.transcript.log.compactSummary"
        || key === "session.transcript.log.compacted";
    }),
  };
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
    const part = parts[i];
    // Only a **tool call** is work (#1062). Everything else that is not speech — a machinery row,
    // a plan, a thinking block — is an aside *about* the turn, and it may land after the closing
    // paragraph: Claude writes `away_summary` a few minutes after a turn ends, an interrupt or a
    // compaction notice follows the text it interrupted. Treating one of those as "the round ended
    // on work" folded the agent's closing message away and left only the aside and the per-turn
    // summary cards on screen. Asides are skipped, whether they trail the answer or sit inside it.
    if (isText(part)) {
      end = i;
      // Keep walking: the run may be several paragraphs long.
      continue;
    }
    if (isToolCall(part)) return end === undefined ? -1 : end;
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
  const { startedAt, endedAt, outcome } = span as Partial<CadreRoundSpan>;
  if (typeof startedAt !== "string" || typeof endedAt !== "string") return undefined;
  /*
    Validated against the vocabulary rather than passed through, for the same reason the ends are: an
    archive written by a newer client can carry a value this build has no word for, and a header that
    printed whatever string it found would put an untranslated wire value on the row.

    A value that fails the check degrades to `"unknown"` rather than to `undefined`, and the
    distinction is the one {@link CadreRoundOutcome} documents: the round *did* report an end, so
    nothing downstream may go back to inferring one from the tool calls.
  */
  if (typeof outcome !== "string") return { startedAt, endedAt };
  const known = outcome === "done" || outcome === "cancelled" || outcome === "failed";
  return { startedAt, endedAt, outcome: known ? outcome : "unknown" };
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
 * pair: half a pair renders as a replacement glyph, which is the one way a truncated string shows
 * something nobody typed.
 */
function firstLine(text: string): string {
  const line = (text.split("\n").find((candidate) => candidate.trim().length > 0) ?? "").trim();
  const points = [...line];
  return points.length <= PROMPT_LINE_LIMIT ? line : `${points.slice(0, PROMPT_LINE_LIMIT).join("")}…`;
}

/** How much of a round's question a hover summary shows. */
export const SUMMARY_PROMPT_LIMIT = 180;
/** How much of a round's final answer a hover summary shows. */
export const SUMMARY_ANSWER_LIMIT = 320;

/**
 * A round as the rail's hover panel says it: what was asked, what the agent finally answered, and
 * when. Both texts are already trimmed to their limits, so the panel never grows taller than a few
 * lines however long the prompt or the reply was.
 */
export interface RoundSummary {
  /** The question, flattened to one paragraph; empty for a reply loaded without its prompt. */
  readonly prompt: string;
  /** The final answer, flattened; `undefined` while nothing has answered, or when the round ended on work. */
  readonly answer: string | undefined;
  readonly startedAt: string | undefined;
  /** `undefined` until something answered: a span whose end equals its start has not ended. */
  readonly endedAt: string | undefined;
}

/**
 * Text for a summary line: markdown markup dropped, every line joined into one paragraph, cut at
 * `limit` code points with an ellipsis.
 *
 * Plain text rather than rendered markdown, because the panel is a glance of a few lines: a
 * heading, a fence or a table would spend them on structure. Underscores are kept, since they are
 * as often an identifier (`snake_case`) as emphasis. Cut in code points for the reason
 * {@link firstLine} gives.
 */
export function summaryText(text: string, limit: number): string {
  // Code is kept as written, only its fences dropped: markup stripped from inside one would change
  // what it says (`base ** exponent`, a `- 1` at the start of a line).
  let fenced = false;
  const lines: string[] = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      continue;
    }
    lines.push(fenced ? line : line.replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/, "").replace(/\*\*|`/g, ""));
  }
  const flat = lines.join(" ").replace(/\s+/g, " ").trim();
  const points = [...flat];
  return points.length <= limit ? flat : `${points.slice(0, limit).join("").trimEnd()}…`;
}

/**
 * The summary of the round that opens at `index` in `messages`, or `undefined` when nothing there
 * opens one.
 *
 * The answer is the text a folded round keeps on screen (the `tail` slots of the message owning
 * the tail), so the panel and the transcript cannot disagree about what the reply was. Called on
 * hover rather than for every round, so it can afford the {@link planAgentRun} pass that
 * {@link indexRounds} deliberately skips.
 */
export function roundSummaryAt(messages: readonly RoundMessageLike[], index: number): RoundSummary | undefined {
  const first = messages[index];
  if (first === undefined || (first.role !== "user" && index !== 0)) return undefined;
  const prompt = first.role === "user" ? first : undefined;
  const agents: RoundMessageLike[] = [];
  for (let at = prompt === undefined ? index : index + 1; at < messages.length; at += 1) {
    const message = messages[at]!;
    if (message.role === "user") break;
    agents.push(message);
  }
  const owner = tailOwnerIndex(agents);
  let answer: string | undefined;
  if (owner !== undefined) {
    const parts = agents[owner]?.content ?? [];
    const text = planAgentRun(parts, true)
      .flatMap((slot) => (slot.kind === "part" && slot.visibility === "tail" ? [(parts[slot.index] as PartLike).text] : []))
      .filter((part): part is string => typeof part === "string")
      .join("\n\n");
    const trimmed = summaryText(text, SUMMARY_ANSWER_LIMIT);
    answer = trimmed.length > 0 ? trimmed : undefined;
  }
  const span = spanOf(prompt);
  return {
    prompt: summaryText(promptTextOf(prompt), SUMMARY_PROMPT_LIMIT),
    answer,
    startedAt: span?.startedAt,
    endedAt: span !== undefined && span.endedAt !== span.startedAt ? span.endedAt : undefined,
  };
}
