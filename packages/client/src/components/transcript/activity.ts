/**
 * What the agent is doing right now, read off the transcript the pane already holds.
 *
 * **Derived, not stored.** The obvious alternative is a store slot fed by the `state_update`
 * ingest, and `ptyIdle` in `store.ts` is exactly that — but for a reason this does not share.
 * `pty.activity` is an *ephemeral edge* with no home in the numbered stream, so a map is the only
 * place it can live and it has to be cleared by hand on disconnect. `state_update` is a numbered
 * event: it survives replay-on-attach, it arrives in order with the events it describes, and
 * `insertBySeq` hands back the *same array* when nothing changed. So a selector memoized on array
 * identity costs nothing and, unlike a slot, cannot go stale against the transcript it describes.
 *
 * The scan is bounded by the current turn — see {@link sessionActivity} — so its cost is the length
 * of one turn rather than of the session.
 */

import type { SessionEventMsg } from "@cadre/protocol";

/**
 * The verb the strip shows. A closed set on purpose: the component turns each into a translated
 * word, and a vendor tool name reaching the DOM as English is how untranslated model output gets
 * into the UI. An unrecognised tool degrades to {@link "running"} with the tool's name as the
 * target, which is the one place a raw name is shown — as data, truncated, never as prose.
 */
export type ActivityVerb =
  | "reading"
  | "editing"
  | "writing"
  | "running"
  | "searching"
  | "fetching"
  | "delegating"
  | "planning"
  | "thinking"
  | "working";

export type SessionActivity =
  | { kind: "idle" }
  /** Blocked on a person — an outstanding permission request is the only cause CADRE models. */
  | { kind: "requires_action"; since: string }
  | {
      kind: "running";
      /** When the turn started: the `ts` of the `state_update` that announced it. */
      since: string;
      verb: ActivityVerb;
      /** What the verb is acting on, already truncated. Untrusted model output — render as text. */
      target?: string;
      /** The in-flight call the verb came from, when it came from one. */
      toolCallId?: string;
    };

/** Longer than a filename and shorter than a line. Model output, so it needs a ceiling. */
const TARGET_LIMIT = 40;

/**
 * How a tool name reads in the strip, and where its target comes from.
 *
 * Keyed on the vendor's name verbatim, because that is what the wire carries and mapping it to a
 * CADRE taxonomy first would only add a second table to keep in step. `ToolCallData.kind` exists
 * and is deliberately *not* used: it is optional, no Claude path sets it, and a table keyed on
 * something usually absent would answer `working` for almost every call.
 */
const TOOLS: Record<string, { verb: ActivityVerb; target?: (input: Record<string, unknown>) => unknown }> = {
  Read: { verb: "reading", target: (i) => basename(i.file_path) },
  NotebookRead: { verb: "reading", target: (i) => basename(i.file_path) },
  Edit: { verb: "editing", target: (i) => basename(i.file_path) },
  NotebookEdit: { verb: "editing", target: (i) => basename(i.notebook_path ?? i.file_path) },
  Write: { verb: "writing", target: (i) => basename(i.file_path) },
  Bash: { verb: "running", target: (i) => firstWord(i.command) },
  PowerShell: { verb: "running", target: (i) => firstWord(i.command) },
  Grep: { verb: "searching", target: (i) => i.pattern },
  Glob: { verb: "searching", target: (i) => i.pattern },
  WebSearch: { verb: "searching", target: (i) => i.query },
  WebFetch: { verb: "fetching", target: (i) => host(i.url) },
  Task: { verb: "delegating", target: (i) => i.description ?? i.subagent_type },
  TodoWrite: { verb: "planning" },
};

/**
 * The basename, splitting on both separators regardless of the machine's own path style.
 *
 * A daemon on Windows and a viewer on macOS are the ordinary case here, so the client cannot use
 * its own platform's separator — and it must not *resolve* the path either. This is a display
 * slice of a string the model chose.
 */
function basename(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const cut = Math.max(value.lastIndexOf("/"), value.lastIndexOf("\\"));
  const tail = cut === -1 ? value : value.slice(cut + 1);
  return tail === "" ? value : tail;
}

/** The command, not its arguments — `pnpm` rather than eighty characters of flags. */
function firstWord(value: unknown): unknown {
  if (typeof value !== "string") return value;
  const word = value.trim().split(/\s+/u, 1)[0];
  return word === "" ? undefined : word;
}

/** The host, or the whole string when it does not parse — never a thrown `URL` error. */
function host(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return new URL(value).host || value;
  } catch {
    return value;
  }
}

function trim(value: unknown): string | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const text = String(value).replace(/\s+/gu, " ").trim();
  if (text === "") return undefined;
  return text.length > TARGET_LIMIT ? `${text.slice(0, TARGET_LIMIT - 1)}…` : text;
}

function dataOf(event: SessionEventMsg): Record<string, unknown> {
  const data = event.event.data;
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {};
}

function idOf(data: Record<string, unknown>): string | undefined {
  const raw = data.toolCallId ?? data.id;
  return typeof raw === "string" && raw !== "" ? raw : undefined;
}

/**
 * What to show above the composer, or `{kind: "idle"}` for "show nothing".
 *
 * Two passes, both bounded by the current turn:
 *
 * **Backwards, to find the turn.** The first `state_update` reached is the newest one in the array,
 * and it is the turn's *start* rather than merely the last thing said about the turn: the daemon
 * publishes that edge exactly once per turn (`activity.rs`'s
 * `a_running_session_does_not_re_announce_itself_on_every_event`) and publishes it when it ingests
 * the prompt, so everything below it in the array is this turn's work and everything above it
 * belongs to the turn before — which is what the scrollback is for. **No `state_update` at all is
 * `idle`**, covering two real cases and not a bug: a daemon older than the event, and a mirrored
 * conversation, which deliberately publishes no state because a re-read transcript is not a running
 * session. Reaching the turn's `user_message` without having found an edge is that same nothing.
 *
 * **Forwards, over that turn**, to find the call still in flight — the newest `tool_call` with no
 * matching `tool_result`. Forwards specifically so the pairing is the one `convert.ts` does:
 * `takeCall` spends each result on the **oldest** unsettled call of that id, because a `toolCallId`
 * is not unique and `call A, call B, result` settles `A`. A backward scan is the cheaper shape and
 * was the first one written, but it can only spend a result on the *newest* preceding call, so on a
 * reused id the two surfaces disagree about which call is running — and two pairings of the same
 * events that disagree is a bug that shows up on one vendor and nowhere else. Both directions are
 * bounded by the same turn, so the order is free and the agreement is not.
 *
 * With no call in flight, a thought newer than the last tool result reads as `thinking`; failing
 * that, `working`. Neither invents detail: "the agent is busy and has not said what with" is a true
 * statement and the honest one to make.
 *
 * So the passes cost one turn's events however long the session is — with one honest exception: a
 * transcript that carries neither an edge nor a `user_message` anywhere (an assistant-only archive)
 * has no boundary to find and is walked to the start, once per change, to answer `idle`.
 */
export function sessionActivity(events: readonly SessionEventMsg[]): SessionActivity {
  let state: string | undefined;
  let since = "";
  /** The first event of the turn: one past the edge that announced it. */
  let start = 0;

  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i]!;
    const kind = event.event.kind;
    if (kind === "state_update") {
      const data = dataOf(event);
      state = typeof data.state === "string" ? data.state : undefined;
      since = event.ts;
      start = i + 1;
      break;
    }
    // The prompt that opened this turn, reached with no edge above it. Nothing has announced a
    // turn, so there is nothing to say about one.
    if (kind === "user_message") break;
  }

  if (state === undefined || state === "idle") return { kind: "idle" };
  if (state === "requires_action") return { kind: "requires_action", since };
  if (state !== "running") return { kind: "idle" };

  /** Calls awaiting a result, in the order they were made — `takeCall`'s candidate list. */
  const unsettled: { id?: string; data: Record<string, unknown> }[] = [];
  let thoughtTs: string | undefined;
  let resultTs: string | undefined;

  for (let i = start; i < events.length; i += 1) {
    const event = events[i]!;
    const kind = event.event.kind;

    if (kind === "tool_call") {
      const data = dataOf(event);
      unsettled.push({ id: idOf(data), data });
      continue;
    }

    if (kind === "tool_result") {
      resultTs = event.ts;
      const id = idOf(dataOf(event));
      // Oldest first, as `takeCall` does. A result with no id cannot be attributed to one call over
      // another, so it retires the oldest outstanding rather than being dropped — the alternative
      // leaves a finished call spinning forever.
      const at = id === undefined ? (unsettled.length > 0 ? 0 : -1) : unsettled.findIndex((c) => c.id === id);
      if (at !== -1) unsettled.splice(at, 1);
      continue;
    }

    if (kind === "agent_thought_chunk") thoughtTs = event.ts;
  }

  const call = unsettled[unsettled.length - 1];
  if (call) return { kind: "running", since, ...describe(call.data) };
  const thinking = thoughtTs !== undefined && (resultTs === undefined || thoughtTs >= resultTs);
  return { kind: "running", since, verb: thinking ? "thinking" : "working" };
}

function describe(data: Record<string, unknown>): { verb: ActivityVerb; target?: string; toolCallId?: string } {
  const name = typeof data.name === "string" ? data.name : "";
  const input = typeof data.input === "object" && data.input !== null ? (data.input as Record<string, unknown>) : {};
  const known = TOOLS[name];
  const toolCallId = idOf(data);
  if (known) {
    const target = known.target ? trim(known.target(input)) : undefined;
    return { verb: known.verb, target, toolCallId };
  }
  // An unknown tool reads as `Running <name>` rather than vanishing. `title` first, because an
  // adapter that set one wrote it for a human; the bare name is the floor.
  return { verb: "running", target: trim(data.title) ?? trim(name), toolCallId };
}
